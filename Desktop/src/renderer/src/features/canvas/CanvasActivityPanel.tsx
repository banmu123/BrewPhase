import type { CanvasActivityEvent } from '@shared/contracts'
import { useI18n } from '../../i18n'

/**
 * AI Activity 面板（Phase 1）：MCP 写操作的事实流。
 *
 * - 数据只来自真实 CanvasActivityEvent（Main 在 DB 提交成功后发布），
 *   绝不根据 AI 的自然语言自述生成条目或计数。
 * - 不显示：原始 Prompt、对话正文、Token、凭据、调试堆栈、文件绝对路径。
 * - 默认折叠成计数胶囊；展开后最近事件在上。点击条目 → 定位（选中对应
 *   节点/关系/便签），不修改任何数据。
 * - MCP Handler 是同步执行路径：只有真实事件到达才出现条目，不做
 *   伪造的「AI 思考中」进度。
 */

type ActivityEntry = {
  icon: string
  text: string
  time: string
  eventId: string
}

function summarize(
  events: CanvasActivityEvent[],
  t: ReturnType<typeof useI18n>['t']
): string[] {
  let added = 0
  let linked = 0
  let moved = 0
  let removed = 0
  let notes = 0
  for (const event of events) {
    switch (event.operation.kind) {
      case 'node_added':
        added += 1
        break
      case 'edge_created':
        linked += 1
        break
      case 'nodes_arranged':
        moved += event.operation.moves.length
        break
      case 'edge_removed':
        removed += 1
        break
      case 'note_created':
        notes += 1
        break
      case 'node_annotated':
        break
    }
  }
  const parts: string[] = []
  if (added > 0) parts.push(t.canvas.activity.summaryAdded(added))
  if (linked > 0) parts.push(t.canvas.activity.summaryLinked(linked))
  if (moved > 0) parts.push(t.canvas.activity.summaryMoved(moved))
  if (removed > 0) parts.push(t.canvas.activity.summaryRemoved(removed))
  if (notes > 0) parts.push(t.canvas.activity.summaryNotes(notes))
  return parts
}

function entryOf(event: CanvasActivityEvent, t: ReturnType<typeof useI18n>['t']): ActivityEntry {
  const time = new Date(event.timestamp).toLocaleTimeString([], { hour12: false })
  switch (event.operation.kind) {
    case 'node_added':
      return { icon: '＋', text: t.canvas.activity.nodeAdded(event.operation.title), time, eventId: event.eventId }
    case 'edge_created':
      return { icon: '⇢', text: t.canvas.activity.edgeCreated(event.operation.relationshipType), time, eventId: event.eventId }
    case 'edge_removed':
      return { icon: '✕', text: t.canvas.activity.edgeRemoved(), time, eventId: event.eventId }
    case 'nodes_arranged':
      return { icon: '⊞', text: t.canvas.activity.nodesArranged(event.operation.moves.length), time, eventId: event.eventId }
    case 'note_created':
      return { icon: '🗒', text: t.canvas.activity.noteCreated(event.operation.title), time, eventId: event.eventId }
    case 'node_annotated':
      return { icon: '✎', text: t.canvas.activity.nodeAnnotated(), time, eventId: event.eventId }
  }
}

export function CanvasActivityPanel(props: {
  events: CanvasActivityEvent[]
  open: boolean
  onToggle: () => void
  onLocate: (event: CanvasActivityEvent) => void
}) {
  const { t } = useI18n()
  const { events } = props
  const summary = summarize(events, t)
  // 面板内最新在上；折叠胶囊只统计事件数
  const entries = [...events].reverse().map((event) => entryOf(event, t))

  return (
    <div className={`activity-panel${props.open ? ' activity-panel--open' : ''}`}>
      <button
        className="activity-panel__toggle"
        aria-label={t.canvas.activity.title}
        aria-expanded={props.open}
        onClick={props.onToggle}
      >
        <span className="activity-panel__brand">AI</span>
        {events.length > 0 ? (
          <span className="activity-panel__count mono">{t.canvas.activity.collapsedHint(events.length)}</span>
        ) : (
          <span className="activity-panel__count">{t.canvas.activity.title}</span>
        )}
        <span className="activity-panel__arrow">{props.open ? '▾' : '▴'}</span>
      </button>
      {props.open && (
        <div className="activity-panel__body" role="log" aria-label={t.canvas.activity.title}>
          <div className="activity-panel__head">
            <span className="activity-panel__title">{t.canvas.activity.title}</span>
            {summary.length > 0 && <span className="activity-panel__summary">{summary.join(' · ')}</span>}
          </div>
          {entries.length === 0 ? (
            <p className="activity-panel__empty">{t.canvas.activity.empty}</p>
          ) : (
            <ul className="activity-panel__list">
              {entries.map((entry) => (
                <li key={entry.eventId}>
                  <button
                    className="activity-panel__item"
                    title={t.canvas.activity.locate}
                    onClick={() => {
                      const match = props.events.find((event) => event.eventId === entry.eventId)
                      if (match) props.onLocate(match)
                    }}
                  >
                    <span className="activity-panel__icon" aria-hidden>{entry.icon}</span>
                    <span className="activity-panel__text">{entry.text}</span>
                    <span className="activity-panel__meta mono">
                      <span className="activity-panel__status">{t.canvas.activity.statusOk}</span>
                      <span className="activity-panel__time">{entry.time}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
