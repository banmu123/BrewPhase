import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CanvasJourney, CanvasJourneyPlacement, CanvasNodeWithRecord } from '@shared/contracts'
import { api } from '../../shared/api'
import { useI18n } from '../../i18n'
import { confirmAction } from '../../shared/ConfirmDialog'
import { EventGlyph, eventTypeAccent } from '../../shared/EventGlyph'
import { EventDetailSections } from '../../shared/EventDetailSections'
import { parseJourneyDetail } from '@shared/contracts'
import {
  createJourneyEvidenceLoader,
  INITIAL_EVIDENCE_LOAD_STATE,
  type JourneyEvidenceLoadState
} from '../records/journey-evidence-view'
import { canvasEvidenceSectionView } from './journey-evidence-section'
import { summarizeJourneyUnpin } from './journey-unpin-ui'
import type { JourneyUnpinHandlerResult } from './journey-unpin-handlers'
import {
  createArtifactController,
  type ArtifactController,
  type ArtifactLoadState,
  type ArtifactTarget
} from '../records/journey-artifact-view'
import { DiffViewer } from '../records/DiffViewer'
import { JourneyEvidenceSummary } from '../records/JourneyEvidenceRows'

/**
 * Journey Inspector 的内容体（§4.4 / §5.2 / §6）。
 *
 * 信息层级（自上而下，越靠上越稳定）：
 * 1. **Journey 头部**——标题、状态、计数、来源，始终可见；
 * 2. **Event 详情**——选中事件时才出现，标题与核心内容最突出，
 *    状态与时间是次级信息；
 * 3. **小节**——业务关系 / 跨记录关系 / 用户笔记，各自一致的标题样式、
 *    间距与分隔，空状态写人话；
 * 4. **危险操作**——「从画布移除」放在最底部、低干扰，且有确认保护。
 *
 * 数据隔离（§6.3）：这里所有写操作只碰 `agent_journey_notes` 与
 * `journey_record_links` 两张表。**没有任何入口能改 `agent_journey_events`**
 * ——事件内容对用户是只读的，用户补充永远是新增行。
 */
export function JourneyInspectorBody(props: {
  journey: CanvasJourney
  eventId: string | null
  canvasId: string
  recordNodes: CanvasNodeWithRecord[]
  /**
   * Batch 6.3.3.4：当前画布是否存在在途操作 lease（CanvasPage 经共享
   * Coordinator 的 useSyncExternalStore 投影）。 true 时禁用 Unpin 入口。
   */
  operationLeaseBusy: boolean
  /** Batch 6.3.3.3 的唯一业务入口：单 Event 解除固定（含 expected/IPC/历史/Barrier）。 */
  unpinEvent: (journeyId: string, eventId: string) => Promise<JourneyUnpinHandlerResult>
  /** 整组解除固定。Inspector 不直接触碰 IPC / Coordinator / History Token。 */
  unpinJourney: (journeyId: string) => Promise<JourneyUnpinHandlerResult>
  onChanged: () => void
  onRemove: () => void
}) {
  const { t, formatDate } = useI18n()
  const { journey, eventId } = props
  const journeyId = journey.placement.journey_id

  // ══ Batch 6.3.3.4：Journey 手动固定状态与解除固定 ═══════════════════════
  /**
   * 固定状态只读真实 DTO（`is_position_manual`），摘要复用 journey-unpin-ui
   * 的 `summarizeJourneyUnpin`（不在组件里重写第二套计数）。事件摆位在
   * `journey.nodes`（事件内容 `journey.events` 没有摆位字段）。
   */
  const unpinSummary = useMemo(() => summarizeJourneyUnpin(journey), [journey])
  const eventPlacement = useMemo(
    () => (eventId ? (journey.nodes.find((node) => node.event_id === eventId) ?? null) : null),
    [journey.nodes, eventId]
  )
  const eventPinned = eventPlacement?.is_position_manual === true

  /**
   * 操作目标身份保护（§四.4）：发起时捕获 {canvasId, journeyId, eventId}，
   * 结果返回时与当前选择比对——用户已切换 Journey / Event 时旧结果不渲染、
   * 旧 pending 不残留到新目标。不取消已进入 Handler 的旧操作（它按原有
   * Lease、CAS、权威重读与 finally 释放流程自行完成）。
   */
  const selectionRef = useRef({ canvasId: props.canvasId, journeyId, eventId })
  selectionRef.current = { canvasId: props.canvasId, journeyId, eventId }

  type UnpinFeedback = {
    target: { canvasId: string; journeyId: string; eventId: string | null }
    kind: 'changed-synced' | 'changed-unsynced' | 'unchanged' | 'stale' | 'busy' | 'invalid-expected' | 'error'
    message?: string
  }
  const [pendingUnpin, setPendingUnpin] = useState<{ journeyId: string; eventId: string | null } | null>(null)
  /** 同步防重复：React 状态批处理存在渲染间隙，双击保护必须走 ref。 */
  const pendingUnpinRef = useRef<{ journeyId: string; eventId: string | null } | null>(null)
  const [unpinFeedback, setUnpinFeedback] = useState<UnpinFeedback | null>(null)

  const eventFeedbackVisible =
    unpinFeedback !== null &&
    unpinFeedback.target.canvasId === props.canvasId &&
    unpinFeedback.target.journeyId === journeyId &&
    unpinFeedback.target.eventId !== null &&
    unpinFeedback.target.eventId === eventId
  const groupFeedbackVisible =
    unpinFeedback !== null &&
    unpinFeedback.target.canvasId === props.canvasId &&
    unpinFeedback.target.journeyId === journeyId &&
    unpinFeedback.target.eventId === null

  const groupUnpinPending = pendingUnpin?.eventId === null && pendingUnpin.journeyId === journeyId
  const eventUnpinPending = pendingUnpin?.eventId !== null && pendingUnpin?.eventId === eventId

  /** 统一把 Handler 判别联合映射为反馈；结果目标不匹配当前选择时整体丢弃。 */
  const settleUnpin = (
    target: { canvasId: string; journeyId: string; eventId: string | null },
    result: JourneyUnpinHandlerResult
  ): void => {
    const current = selectionRef.current
    const stillSameTarget =
      current.canvasId === target.canvasId &&
      current.journeyId === target.journeyId &&
      (current.eventId ?? null) === target.eventId
    if (!stillSameTarget) return
    let message: string | undefined
    if (result.status === 'stale' || result.status === 'error') message = result.message
    else if (result.status === 'invalid-expected') message = result.reason
    setUnpinFeedback({
      target,
      kind:
        result.status === 'changed'
          ? result.casSynced
            ? 'changed-synced'
            : 'changed-unsynced'
          : result.status,
      message
    })
  }

  const runEventUnpin = useCallback(async () => {
    const handler = props.unpinEvent
    if (!handler || !eventId || pendingUnpinRef.current || props.operationLeaseBusy) return
    const target = { canvasId: props.canvasId, journeyId, eventId }
    const pending = { journeyId, eventId }
    pendingUnpinRef.current = pending
    setUnpinFeedback(null)
    setPendingUnpin(pending)
    try {
      let result: JourneyUnpinHandlerResult
      try {
        result = await handler(journeyId, eventId)
      } catch (cause) {
        // Handler 正常路径不 reject（IPC 错误已归类为结果）；防御性兜底按 error 呈现。
        result = {
          status: 'error',
          message: (cause as Error).message,
          historyRefreshed: false,
          casSynced: false
        }
      }
      settleUnpin(target, result)
    } finally {
      pendingUnpinRef.current = null
      setPendingUnpin(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.unpinEvent, props.operationLeaseBusy, eventId, journeyId, props.canvasId])

  const runGroupUnpin = useCallback(async () => {
    const handler = props.unpinJourney
    if (!handler || pendingUnpinRef.current || props.operationLeaseBusy) return
    // 没有可解除固定内容时禁止操作（按钮层与逻辑层双保险）。
    if (!unpinSummary.canUnpinJourney) return
    const scope = t.canvas.journey.unpinConfirmScope(
      unpinSummary.groupIsManual,
      unpinSummary.manualEventCount
    )
    const confirmed = await confirmAction({
      title: t.canvas.journey.unpinConfirmTitle,
      description: scope,
      confirmLabel: t.canvas.journey.unpinJourney,
      cancelLabel: t.common.cancel
    })
    // 取消确认：零 IPC、零数据库写入、零 History 变化。
    if (!confirmed) return
    const target = { canvasId: props.canvasId, journeyId, eventId: null }
    const pending = { journeyId, eventId: null }
    pendingUnpinRef.current = pending
    setUnpinFeedback(null)
    setPendingUnpin(pending)
    try {
      let result: JourneyUnpinHandlerResult
      try {
        result = await handler(journeyId)
      } catch (cause) {
        result = {
          status: 'error',
          message: (cause as Error).message,
          historyRefreshed: false,
          casSynced: false
        }
      }
      settleUnpin(target, result)
    } finally {
      pendingUnpinRef.current = null
      setPendingUnpin(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    props.unpinJourney,
    props.operationLeaseBusy,
    props.canvasId,
    journeyId,
    unpinSummary,
    t
  ])

  /** 判别联合 → 反馈节点（全部走既有 hint / error 样式与 i18n 键）。 */
  const unpinFeedbackNode = (kind: UnpinFeedback['kind'], message?: string) => {
    const { journey: j } = t.canvas
    switch (kind) {
      case 'changed-synced':
        return (
          <p className="journey-inspector__hint" role="status">
            ✓ {j.unpinDone}
          </p>
        )
      case 'changed-unsynced':
        return (
          <p className="journey-inspector__hint" role="status">
            ✓ {j.unpinDoneUnsynced}
          </p>
        )
      case 'unchanged':
        return (
          <p className="journey-inspector__hint" role="status">
            {j.unpinUnchanged}
          </p>
        )
      case 'busy':
        return (
          <p className="journey-inspector__hint" role="status">
            {j.unpinBusy}
          </p>
        )
      case 'stale':
        return <p className="error">{j.unpinStale(message ?? '')}</p>
      case 'invalid-expected':
        return <p className="error">{j.unpinInvalidExpected(message ?? '')}</p>
      case 'error':
        return <p className="error">{j.unpinError(message ?? '')}</p>
    }
  }
  // ═════════════════════════════════════════════════════════════════════════

  const [noteDraft, setNoteDraft] = useState('')
  const [noteState, setNoteState] = useState<'idle' | 'saving' | 'saved'>('idle')
  const [error, setError] = useState<string | null>(null)

  // 建立连接：目标记录必须已在画布上（§5.2.5 说必要时先加进画布）。
  const [linkRecordId, setLinkRecordId] = useState('')
  const [linkType, setLinkType] = useState('references')
  const [linkState, setLinkState] = useState<'idle' | 'busy' | 'done'>('idle')

  const event = useMemo(
    () => journey.events.find((item) => item.id === eventId) ?? null,
    [journey.events, eventId]
  )

  /** 结构化执行详情：拿不到就是 null（旧事件显示原始摘要，不放空卡片）。 */
  const structured = useMemo(
    () => parseJourneyDetail(event?.metadata ?? null),
    [event]
  )

  /**
   * P6：Workspace Evidence 区域（复用 R6-P5.1 / P5.2 全链路）。
   * 与 Records 的 JourneyDetail 完全同一套数据接入：
   * - evidence loader：loading / loaded / failed 三态 + 序号守卫——快速切换
   *   Journey 时在途旧结果作废，绝不显示上一条 Journey 的证据（§八.9）；
   * - artifact controller：点开才读正文，三元组归属校验在主进程
   *   （`readArtifact`），Renderer 不碰文件系统、不调 git（§五 禁令）；
   * - `journeyEvidenceViews` 只在 loaded 产出——查询失败时绝不把
   *   「读取失败」伪装成「没有证据」。
   */
  const [evidenceState, setEvidenceState] = useState<JourneyEvidenceLoadState>(
    INITIAL_EVIDENCE_LOAD_STATE
  )
  const evidenceLoaderRef = useRef<ReturnType<typeof createJourneyEvidenceLoader> | null>(null)
  useEffect(() => {
    const loader = createJourneyEvidenceLoader({
      fetchEvidence: (id) => api.agentJourneys.evidence(id),
      onChange: setEvidenceState
    })
    evidenceLoaderRef.current = loader
    loader.open(journeyId)
    const off = api.app.onChanged((domain) => {
      if (domain === 'agentJourneys') loader.refresh()
    })
    return () => {
      off()
      loader.dispose()
      evidenceLoaderRef.current = null
    }
  }, [journeyId])
  const retryEvidence = useCallback(() => evidenceLoaderRef.current?.retry(), [])

  const [artifactStates, setArtifactStates] = useState<ReadonlyMap<string, ArtifactLoadState>>(
    new Map()
  )
  const [artifactTarget, setArtifactTarget] = useState<ArtifactTarget | null>(null)
  const artifactControllerRef = useRef<ArtifactController | null>(null)
  useEffect(() => {
    const controller = createArtifactController({
      fetchArtifact: (id, snapshotId, fileId) =>
        api.agentJourneys.evidenceArtifact(id, snapshotId, fileId),
      onChange: (next) => setArtifactStates(next)
    })
    artifactControllerRef.current = controller
    setArtifactStates(new Map())
    setArtifactTarget(null) // 切换 Journey：旧弹层立即关闭（与 Records 同语义）
    return () => {
      controller.dispose()
      artifactControllerRef.current = null
    }
  }, [journeyId])

  const openArtifact = useCallback((target: ArtifactTarget) => {
    setArtifactTarget(target)
    artifactControllerRef.current?.load(target)
  }, [])
  const retryArtifact = useCallback(() => {
    if (artifactTarget) artifactControllerRef.current?.load(artifactTarget)
  }, [artifactTarget])
  const closeArtifact = useCallback(() => setArtifactTarget(null), [])

  /** 证据区域视图（五态判别联合，纯函数可单测；组件只照它渲染）。 */
  const evidenceSection = useMemo(
    () => canvasEvidenceSectionView(evidenceState, { events: journey.events }, eventId),
    [evidenceState, journey.events, eventId]
  )

  const [notes, setNotes] = useState<Array<{ id: string; event_id: string | null; body: string }>>(
    []
  )
  const [links, setLinks] = useState<
    Array<{ id: string; event_id: string; record_id: string; relationship_type: string }>
  >([])
  const [loadedFor, setLoadedFor] = useState<string | null>(null)

  const reload = useCallback(() => {
    api.agentJourneys
      .get(journeyId)
      .then((detail) => {
        setNotes(
          detail.notes.map((note) => ({ id: note.id, event_id: note.event_id, body: note.body }))
        )
        setLinks(
          detail.links.map((link) => ({
            id: link.id,
            event_id: link.event_id,
            record_id: link.record_id,
            relationship_type: link.relationship_type
          }))
        )
        setLoadedFor(journeyId)
      })
      .catch((cause: Error) => setError(cause.message))
  }, [journeyId])

  // 首次展开 / 换了 Journey 时取一次；写操作后由 reload() 手动再取。
  useEffect(() => {
    if (loadedFor === journeyId) return
    let alive = true
    api.agentJourneys
      .get(journeyId)
      .then((detail) => {
        if (!alive) return
        setNotes(
          detail.notes.map((note) => ({ id: note.id, event_id: note.event_id, body: note.body }))
        )
        setLinks(
          detail.links.map((link) => ({
            id: link.id,
            event_id: link.event_id,
            record_id: link.record_id,
            relationship_type: link.relationship_type
          }))
        )
        setLoadedFor(journeyId)
      })
      .catch((cause: Error) => {
        if (alive) setError(cause.message)
      })
    return () => {
      alive = false
    }
  }, [loadedFor, journeyId])

  const visibleNotes = notes.filter((note) =>
    eventId ? note.event_id === eventId : note.event_id === null
  )
  const visibleLinks = eventId ? links.filter((link) => link.event_id === eventId) : []

  const saveNote = useCallback(async () => {
    const body = noteDraft.trim()
    if (!body || noteState === 'saving') return
    setNoteState('saving')
    setError(null)
    try {
      await api.agentJourneys.createNote(journeyId, body, eventId)
      setNoteDraft('')
      setNoteState('saved')
      reload()
      props.onChanged()
      window.setTimeout(() => setNoteState('idle'), 1800)
    } catch (cause) {
      setError((cause as Error).message)
      setNoteState('idle')
    }
  }, [noteDraft, noteState, eventId, journeyId, props, reload])

  const deleteNote = useCallback(
    async (id: string) => {
      setError(null)
      try {
        await api.agentJourneys.removeNote(id)
        reload()
        props.onChanged()
      } catch (cause) {
        setError((cause as Error).message)
      }
    },
    [props, reload]
  )

  const createLink = useCallback(async () => {
    if (!eventId || !linkRecordId || linkState === 'busy') return
    setLinkState('busy')
    setError(null)
    try {
      await api.agentJourneys.createLink({
        journeyId,
        eventId,
        recordId: linkRecordId,
        relationshipType: linkType as 'references'
      })
      setLinkState('done')
      setLinkRecordId('')
      reload()
      props.onChanged()
      window.setTimeout(() => setLinkState('idle'), 1800)
    } catch (cause) {
      setError((cause as Error).message)
      setLinkState('idle')
    }
  }, [eventId, linkRecordId, linkType, linkState, journeyId, props, reload])

  const deleteLink = useCallback(
    async (id: string) => {
      setError(null)
      try {
        await api.agentJourneys.removeLink(id)
        reload()
        props.onChanged()
      } catch (cause) {
        setError((cause as Error).message)
      }
    },
    [props, reload]
  )

  /** 从画布移除：只删摆位，但仍然是破坏性操作 → 要确认。 */
  const removeFromCanvas = useCallback(async () => {
    const confirmed = await confirmAction({
      title: t.canvas.journey.removeFromCanvas,
      description: t.canvas.journey.removeFromCanvasHint,
      confirmLabel: t.canvas.journey.removeFromCanvas,
      cancelLabel: t.common.cancel,
      tone: 'danger'
    })
    if (confirmed) props.onRemove()
  }, [t, props])

  const statusLabel =
    t.canvas.journey.status[journey.journey?.status as keyof typeof t.canvas.journey.status] ??
    journey.journey?.status ??
    ''

  const accent = event ? eventTypeAccent(event.event_type) : null

  return (
    <div className="journey-inspector">
      {/* ── 1. Journey 头部：稳定信息区 ─────────────────────── */}
      <div className="journey-inspector__head">
        <span className="journey-type-badge">
          <EventGlyph type="outcome" size={13} />
          {t.canvas.journey.detailTitle}
        </span>
        <h2 className="detail-title">{journey.journey?.title ?? ''}</h2>
        <div className="journey-meta-chips">
          <span className="journey-chip journey-chip--status" data-status={journey.journey?.status}>
            {statusLabel}
          </span>
          <span className="journey-chip">
            {t.canvas.journey.eventCount(journey.events.length)}
          </span>
          {journey.journey?.source_agent && (
            <span className="journey-chip">
              {t.canvas.journey.source(journey.journey.source_agent)}
            </span>
          )}
        </div>
        {/* Batch 6.3.3.4：整组固定摘要与解除入口（摘要来自 summarizeJourneyUnpin）。 */}
        {unpinSummary.canUnpinJourney && (
          <div className="journey-inline" style={{ marginTop: 8 }}>
            <span className="journey-chip">
              {t.canvas.journey.pinnedSummary(unpinSummary.groupIsManual, unpinSummary.manualEventCount)}
            </span>
            <button
              type="button"
              className="button"
              disabled={pendingUnpin !== null || props.operationLeaseBusy}
              onClick={() => void runGroupUnpin()}
            >
              {groupUnpinPending ? t.canvas.journey.unpinPending : t.canvas.journey.unpinJourney}
            </button>
          </div>
        )}
        {groupFeedbackVisible && unpinFeedback && unpinFeedbackNode(unpinFeedback.kind, unpinFeedback.message)}
        {journey.journey?.goal && <p className="note">{journey.journey.goal}</p>}
      </div>

      {/* ── 2. Event 详情：选中时出现，标题与核心内容最突出 ──── */}
      {event && (
        <section className="journey-inspector__section">
          <div className="journey-event__head">
            <span className="journey-event__seq">
              {t.canvas.journey.sequence(event.sequence)}
            </span>
            <span
              className="journey-event__glyph"
              style={{ color: `var(${accent ?? '--ink-faint'})` }}
            >
              <EventGlyph type={event.event_type} size={15} accent={accent ?? undefined} />
            </span>
            <span className="journey-event__type">
              {t.canvas.journey.eventType[
                event.event_type as keyof typeof t.canvas.journey.eventType
              ] ?? event.event_type}
            </span>
            <span className="journey-event__status" data-status={event.status}>
              {t.canvas.journey.eventStatus[
                event.status as keyof typeof t.canvas.journey.eventStatus
              ] ?? event.status}
            </span>
            <span className="journey-event__time">{formatDate(event.occurred_at)}</span>
          </div>

          {/* Batch 6.3.3.4：单 Event 固定状态与解除入口（只读 DTO 的 is_position_manual）。 */}
          {eventPinned && (
            <div className="journey-inline" style={{ marginTop: 8 }}>
              <span className="journey-chip">{t.canvas.journey.pinnedBadge}</span>
              <button
                type="button"
                className="button"
                disabled={pendingUnpin !== null || props.operationLeaseBusy}
                onClick={() => void runEventUnpin()}
              >
                {eventUnpinPending ? t.canvas.journey.unpinPending : t.canvas.journey.unpinEvent}
              </button>
            </div>
          )}
          {eventFeedbackVisible && unpinFeedback && unpinFeedbackNode(unpinFeedback.kind, unpinFeedback.message)}

          <div className="journey-event__title">{event.title}</div>
          {event.summary && <div className="journey-event__summary">{event.summary}</div>}

          {event.content && (
            <div className="journey-event__detail">
              <span className="journey-event__detail-label">
                {t.canvas.journey.eventType.execution}
              </span>
              <p>{event.content}</p>
            </div>
          )}
          {event.reason && (
            <div className="journey-event__detail">
              <span className="journey-event__detail-label">
                {t.canvas.journey.eventType.decision}
              </span>
              <p>{event.reason}</p>
            </div>
          )}

          {/*
            * §9.2 分区详情：修改位置 / 决策依据 / 实际验证 / 证据来源……
            * 与 Records 详情共用同一份渲染实现，两处不会漂移。
            * 旧事件给一句明确说明，不放空卡片占位。
            */}
          {structured ? (
            <EventDetailSections
              detail={structured}
              evidenceLevel={event.evidence_level}
              metadata={event.metadata}
            />
          ) : (
            <p className="journey-inspector__hint" style={{ marginTop: 10 }}>
              {t.records.journey.detail.noDetail}
            </p>
          )}
        </section>
      )}

      {/* ── 2b. Workspace Evidence（P6）：与 Records 详情同一渲染实现 ── */}
      <section className="journey-inspector__section">
        <h3 className="journey-inspector__title">{t.canvas.journey.evidenceSection}</h3>
        {/*
          * 三态显式区分（§五）：读取中 / 读取失败（可重试）/ 已读取。
          * 「查询失败」绝不伪装成「没有证据」；没有证据的旧 Journey 走
          * 事件级空态（unconfirmed → 不完整），不冒充完整观察。
          */}
        {evidenceSection.kind === 'loading' && (
          <p className="journey-inspector__hint" role="status">
            {t.records.journey.evidence.loading}
          </p>
        )}
        {evidenceSection.kind === 'failed' && (
          <div className="journey-inline">
            <p className="journey-inspector__hint">{t.records.journey.evidence.loadFailed}</p>
            <button
              type="button"
              className="button button--ghost"
              onClick={retryEvidence}
            >
              {t.records.journey.evidence.retry}
            </button>
          </div>
        )}
        {evidenceSection.kind === 'no-selection' && (
          <p className="journey-inspector__hint">{t.canvas.journey.selectEventFirst}</p>
        )}
        {evidenceSection.kind === 'no-evidence' && (
          <p className="journey-inspector__hint">{t.canvas.journey.evidenceNone}</p>
        )}
        {evidenceSection.kind === 'event-not-captured' && (
          <p className="journey-inspector__hint">{t.canvas.journey.evidenceEventNone}</p>
        )}
        {evidenceSection.kind === 'no-detail' && (
          <p className="journey-inspector__hint">{t.records.journey.detail.noDetail}</p>
        )}
        {evidenceSection.kind === 'evidence' && (
          <JourneyEvidenceSummary
            view={evidenceSection.view}
            expanded={true}
            journeyId={journeyId}
            endSnapshotId={evidenceSection.view.endSnapshotId}
            onView={openArtifact}
          />
        )}
      </section>

      {/* ── 3a. 业务关系 ────────────────────────────────────── */}
      <section className="journey-inspector__section">
        <h3 className="journey-inspector__title">{t.canvas.journey.timeline}</h3>
        {!event ? (
          <p className="journey-inspector__hint">{t.canvas.journey.selectEventFirst}</p>
        ) : journey.edges.filter((edge) => edge.from_event_id === event.id).length === 0 ? (
          <p className="journey-inspector__empty">{t.canvas.journey.edgeEmpty}</p>
        ) : (
          journey.edges
            .filter((edge) => edge.from_event_id === event.id)
            .map((edge) => (
              <div key={edge.id} className="journey-event__edge">
                {t.canvas.journey.edgeType[
                  edge.relationship_type as keyof typeof t.canvas.journey.edgeType
                ] ?? edge.relationship_type}{' '}
                →{' '}
                {journey.events.find((item) => item.id === edge.to_event_id)?.title ??
                  t.canvas.journey.eventMissing}
              </div>
            ))
        )}
      </section>

      {/* ── 3b. 跨记录关系 ──────────────────────────────────── */}
      <section className="journey-inspector__section">
        <h3 className="journey-inspector__title">{t.canvas.journey.linkToRecord}</h3>

        {!eventId ? (
          <p className="journey-inspector__hint">{t.canvas.journey.selectEventFirst}</p>
        ) : (
          <>
            {visibleLinks.length === 0 ? (
              <p className="journey-inspector__empty">{t.canvas.journey.linkEmpty}</p>
            ) : (
              <ul className="journey-notes">
                {visibleLinks.map((link) => {
                  const target = props.recordNodes.find((node) => node.recordID === link.record_id)
                  return (
                    <li key={link.id} className="journey-event__link">
                      <span className="journey-event__link-type">
                        {t.canvas.journey.linkType[
                          link.relationship_type as keyof typeof t.canvas.journey.linkType
                        ] ?? link.relationship_type}
                      </span>
                      <span className="journey-event__link-title">
                        {target?.recordTitle || t.records.journey.recordUnavailable}
                      </span>
                      <button
                        type="button"
                        className="button button--ghost journey-note__delete"
                        onClick={() => void deleteLink(link.id)}
                      >
                        {t.canvas.journey.linkRemove}
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}

            {props.recordNodes.length === 0 ? (
              <p className="journey-inspector__empty">{t.canvas.journey.addRecordTarget}</p>
            ) : (
              <div className="journey-inline">
                <select
                  value={linkRecordId}
                  onChange={(event2) => setLinkRecordId(event2.target.value)}
                  aria-label={t.canvas.journey.linkPickRecord}
                >
                  <option value="">{t.canvas.journey.linkPickRecord}</option>
                  {props.recordNodes.map((node) => (
                    <option key={node.id} value={node.recordID}>
                      {node.recordTitle || node.recordID.slice(0, 8)}
                    </option>
                  ))}
                </select>
                <select
                  value={linkType}
                  onChange={(event2) => setLinkType(event2.target.value)}
                  aria-label={t.canvas.journey.linkToRecord}
                >
                  {(['references', 'supports', 'produces', 'validates', 'related_to'] as const).map(
                    (kind) => (
                      <option key={kind} value={kind}>
                        {t.canvas.journey.linkType[kind]}
                      </option>
                    )
                  )}
                </select>
                <button
                  type="button"
                  className="button"
                  disabled={!linkRecordId || linkState === 'busy'}
                  onClick={() => void createLink()}
                >
                  {linkState === 'busy' ? t.records.journey.noteSaving : t.canvas.journey.linkCreate}
                </button>
              </div>
            )}
            {linkState === 'done' && (
              <p className="journey-inspector__hint" role="status">
                ✓ {t.canvas.journey.linkCreated}
              </p>
            )}
          </>
        )}
      </section>

      {/* ── 3c. 用户笔记：暖纸底，与 Agent 原始事件分离 ─────── */}
      <section className="journey-inspector__section">
        <h3 className="journey-inspector__title">{t.canvas.journey.noteLabel}</h3>
        <p className="journey-inspector__hint">
          {eventId ? t.canvas.journey.noteEventLevel : t.canvas.journey.noteJourneyLevel}
        </p>

        {visibleNotes.length === 0 ? (
          <p className="journey-inspector__empty">{t.canvas.journey.noteEmpty}</p>
        ) : (
          <ul className="journey-notes">
            {visibleNotes.map((note) => (
              <li key={note.id} className="journey-note">
                <p>{note.body}</p>
                <button
                  type="button"
                  className="button button--ghost journey-note__delete"
                  onClick={() => void deleteNote(note.id)}
                >
                  {t.canvas.journey.noteDelete}
                </button>
              </li>
            ))}
          </ul>
        )}

        <div className="journey-note-editor">
          <textarea
            className="journey-note-editor__input"
            rows={2}
            placeholder={t.canvas.journey.notePlaceholder}
            value={noteDraft}
            onChange={(event2) => {
              setNoteDraft(event2.target.value)
              if (noteState === 'saved') setNoteState('idle')
            }}
            onKeyDown={(event2) => {
              if (event2.key === 'Enter' && (event2.metaKey || event2.ctrlKey)) {
                event2.preventDefault()
                void saveNote()
              }
            }}
          />
          <div className="journey-note-editor__actions">
            <button
              type="button"
              className="button"
              disabled={!noteDraft.trim() || noteState === 'saving'}
              onClick={() => void saveNote()}
            >
              {noteState === 'saving'
                ? t.records.journey.noteSaving
                : t.canvas.journey.noteSave}
            </button>
            {noteState === 'saved' && (
              <span className="journey-note-editor__feedback" role="status">
                ✓ {t.records.journey.noteSaved}
              </span>
            )}
          </div>
        </div>
      </section>

      {/* ── 图例：三条连接不靠猜 ─────────────────────────────── */}
      <section className="journey-inspector__section">
        <h3 className="journey-inspector__title">{t.canvas.journey.legendTitle}</h3>
        <div className="journey-legend">
          <div className="journey-legend__row">
            <span className="journey-legend__swatch journey-legend__swatch--sequence" />
            {t.canvas.journey.legendSequence}
          </div>
          <div className="journey-legend__row">
            <span className="journey-legend__swatch journey-legend__swatch--edge" />
            {t.canvas.journey.legendEdge}
          </div>
          <div className="journey-legend__row">
            <span className="journey-legend__swatch journey-legend__swatch--record" />
            {t.canvas.journey.legendRecord}
          </div>
        </div>
      </section>

      {error && <p className="error">{error}</p>}

      {/* P5.2 Diff Viewer 弹层：点开才读正文（与 Records 同一组件、同一读取链路） */}
      {artifactTarget && (
        <DiffViewer
          target={artifactTarget}
          state={artifactStates.get(artifactTarget.fileId)}
          onClose={closeArtifact}
          onRetry={retryArtifact}
        />
      )}


      {/* ── 4. 危险操作：最低干扰 + 确认保护 ─────────────────── */}
      <div className="journey-inspector__danger">
        <button type="button" className="button" onClick={() => void removeFromCanvas()}>
          {t.canvas.journey.removeFromCanvas}
        </button>
        <p className="journey-inspector__danger-hint">{t.canvas.journey.removeFromCanvasHint}</p>
      </div>
    </div>
  )
}

/** 分组行的类型收窄辅助：`event_id` 为 null 才是分组行。 */
export function isGroupPlacement(placement: CanvasJourneyPlacement): boolean {
  return placement.event_id === null
}
