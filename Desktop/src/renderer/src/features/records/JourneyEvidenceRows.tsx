import { useI18n } from '../../i18n'
import type { EventEvidenceView, EvidenceFileRowView } from './journey-evidence-view'
import { artifactFetchTarget, type ArtifactTarget } from './journey-artifact-view'

/**
 * Journey Evidence 时间线的**共享渲染组件**（R6-P6：Records 与 Canvas 共用）。
 *
 * 从 `JourneyDetail.tsx` 原样搬移的三个子组件——两处入口渲染同一实现，
 * 保证 Canvas Journey Inspector 与 Records 详情的证据展示**永不漂移**：
 * - `JourneyEvidenceSummary`：事件级摘要（置信度/计数/空态/文件行）；
 * - `EvidenceFileRow`：文件级对照行（Agent Reported 与 Workspace Observed
 *   分块带来源标签，绝不合并成无法判断来源的一段描述）；
 * - `EvidenceUndeterminedRow`：「无法判定」独立行（P5.1.1，不是第四种归因）。
 *
 * 语义约束（搬运时原样保留，改动必须先在 Records 侧验证）：
 * - 不渲染任何 Diff 正文（按需读取属 P5.2，正文只经 `ArtifactTarget` 回调）；
 * - 归因 / 变化类型 / Artifact 类型与省略原因全部 i18n 中立 token + 组件解析；
 * - `reported_only` 保留「不代表报告不真实」的解释；历史行如实标注
 *   「未保存观察状态」，不伪造。
 */

/**
 * 单个执行事件的 Evidence 摘要（P5.1 §五.1/5.4）：
 * 置信度与计数常驻（紧凑一行），文件级对照只在事件展开后出现。
 * **不渲染任何 Diff 正文**（按需读取属 P5.2）。
 */
export function JourneyEvidenceSummary(props: {
  view: EventEvidenceView
  expanded: boolean
  journeyId: string
  endSnapshotId: string | null
  onView: (target: ArtifactTarget) => void
}) {
  const { t } = useI18n()
  const { view } = props
  const evidenceT = t.records.journey.evidence
  const confKey = view.confidence as keyof typeof evidenceT.confidence
  const counts = view.counts
  return (
    <div className="journey-event__evidence" data-confidence={view.confidence}>
      <div className="journey-evidence__line">
        <span className="journey-evidence__confidence">
          {evidenceT.confidence[confKey] ?? view.confidence}
        </span>
        <span className="journey-evidence__counts">
          {evidenceT.countsLine(
            counts.reported,
            counts.observed,
            counts.matched,
            counts.reportedOnly,
            counts.observedOnly
          )}
        </span>
        {counts.undetermined > 0 && (
          <span className="journey-evidence__counts journey-evidence__undetermined">
            {evidenceT.undeterminedCount(counts.undetermined)}
          </span>
        )}
      </div>
      {/*
        * §五.4 + P5.1.1 §五：空态按窗口置信度三分——完整才允许说「未发现
        * 变化」；HEAD 移动只说「没识别出文件级净变化」；不完整绝不给确定性
        * 结论。存在（已确认或无法判定）条目时不显示空态。
        */}
      {view.emptyKind !== 'none' && (
        <p className="journey-evidence__empty">
          {view.emptyKind === 'complete'
            ? evidenceT.emptyComplete
            : view.emptyKind === 'head_moved'
              ? evidenceT.emptyHeadMoved
              : evidenceT.emptyIncomplete}
        </p>
      )}
      {props.expanded && view.fileRows.length > 0 && (
        <ul className="journey-evidence__files">
          {view.fileRows.map((row) => (
            <EvidenceFileRow
              key={row.key}
              row={row}
              journeyId={props.journeyId}
              endSnapshotId={props.endSnapshotId}
              onView={props.onView}
            />
          ))}
        </ul>
      )}
      {/*
        * P5.1.1 §三：无法判定的观察独立成区——不是第四种归因，只是
        * 「净变化无法确认」的证据状态；artifact 类型与省略原因原样带出。
        */}
      {props.expanded && view.undeterminedRows.length > 0 && (
        <ul className="journey-evidence__files journey-evidence__files--undetermined">
          {view.undeterminedRows.map((row) => (
            <EvidenceUndeterminedRow key={row.key} row={row} />
          ))}
        </ul>
      )}
    </div>
  )
}

/**
 * 「无法判定」行（P5.1.1 §三）：路径 + Workspace Observed 来源标签 +
 * 「净变化不可判定」状态 + Artifact 类型与省略原因。
 * 独立证据状态——不进三类归因、不带作者推断。
 */
export function EvidenceUndeterminedRow(props: {
  row: NonNullable<EventEvidenceView['undeterminedRows']>[number]
}) {
  const { t } = useI18n()
  const evidenceT = t.records.journey.evidence
  const { row } = props
  const changeKindKey = row.changeKind as keyof typeof evidenceT.changeKind
  const artifactKindKey = row.artifactKind as keyof typeof evidenceT.artifactKind | undefined
  const omissionKey = row.artifactOmission as keyof typeof evidenceT.artifactOmission | undefined
  return (
    <li className="journey-evidence-file" data-attribution="undetermined">
      <div className="journey-evidence-file__head">
        <code className="journey-evidence-file__path">{row.path}</code>
        <span className="journey-evidence-file__attribution">{evidenceT.observation.unavailable}</span>
      </div>
      <div className="journey-evidence-file__side journey-evidence-file__side--workspace">
        <span className="journey-evidence-file__side-label">{evidenceT.workspaceObserved}</span>
        <span className="journey-evidence-file__side-body">
          {evidenceT.changeKind[changeKindKey] ?? row.changeKind}
          {' · '}
          {evidenceT.observation.unavailable}
          {row.artifactKind &&
            ` · ${
              artifactKindKey ? evidenceT.artifactKind[artifactKindKey] : row.artifactKind
            }${
              row.artifactOmission && omissionKey
                ? `（${evidenceT.artifactOmission[omissionKey]}）`
                : ''
            }`}
        </span>
      </div>
    </li>
  )
}

/**
 * 文件级对照行（P5.1 §五.2）：Agent Reported 与 Workspace Observed
 * **分块、带来源标签**，绝不合并成无法判断来源的一段描述。
 * reported_only 保留「不代表报告不真实」的既有解释（§五.3）。
 */
export function EvidenceFileRow(props: {
  row: EvidenceFileRowView
  journeyId: string
  endSnapshotId: string | null
  onView: (target: ArtifactTarget) => void
}) {
  const { t } = useI18n()
  const evidenceT = t.records.journey.evidence
  const { row } = props
  const attrKey = row.attribution as keyof typeof evidenceT.attribution
  const reportedTypeKey = row.reported?.changeType as
    | keyof typeof t.records.journey.detail.changeType
    | undefined
  const changeKindKey = row.observed?.changeKind as
    | keyof typeof evidenceT.changeKind
    | undefined
  const artifactKindKey = row.observed?.artifactKind as
    | keyof typeof evidenceT.artifactKind
    | undefined
  const artifactOmissionKey = row.observed?.artifactOmission as
    | keyof typeof evidenceT.artifactOmission
    | undefined
  // 历史行（observation_status = null）如实标注「未保存观察状态」，不伪造。
  const observationLabel =
    row.observed?.observationStatus === null || row.observed?.observationStatus === undefined
      ? evidenceT.observation.legacy
      : evidenceT.observation[row.observed.observationStatus]
  return (
    <li className="journey-evidence-file" data-attribution={row.attribution}>
      <div className="journey-evidence-file__head">
        <code className="journey-evidence-file__path">{row.path}</code>
        <span className="journey-evidence-file__attribution">
          {evidenceT.attribution[attrKey] ?? row.attribution}
        </span>
      </div>
      {row.reported && (
        <div className="journey-evidence-file__side journey-evidence-file__side--agent">
          <span className="journey-evidence-file__side-label">{evidenceT.agentReported}</span>
          <span className="journey-evidence-file__side-body">
            {reportedTypeKey
              ? t.records.journey.detail.changeType[reportedTypeKey]
              : row.reported.changeType}
            {' · '}
            {row.reported.changeSummary}
            {row.reported.previousPath && ` · ${evidenceT.renameFrom(row.reported.previousPath)}`}
          </span>
        </div>
      )}
      {row.observed && (
        <div className="journey-evidence-file__side journey-evidence-file__side--workspace">
          <span className="journey-evidence-file__side-label">{evidenceT.workspaceObserved}</span>
          <span className="journey-evidence-file__side-body">
            {changeKindKey ? evidenceT.changeKind[changeKindKey] : row.observed.changeKind}
            {row.observed.insertions !== null &&
              row.observed.deletions !== null &&
              ` · ${evidenceT.diffStat(row.observed.insertions, row.observed.deletions)}`}
            {row.observed.renameFrom && ` · ${evidenceT.renameFrom(row.observed.renameFrom)}`}
            {' · '}
            {observationLabel}
            {row.observed.artifactKind &&
              ` · ${
                artifactKindKey
                  ? evidenceT.artifactKind[artifactKindKey]
                  : row.observed.artifactKind
              }${
                row.observed.artifactOmission && artifactOmissionKey
                  ? `（${evidenceT.artifactOmission[artifactOmissionKey]}）`
                  : ''
              }`}
          </span>
        </div>
      )}
      {row.attribution === 'reported_only' && (
        <p className="journey-evidence-file__hint">{evidenceT.reportedOnlyHint}</p>
      )}
      {/*
        * P5.2 §四：读取入口只在**有 Workspace Observation** 时出现——
        * reported_only 没有观察行 → 结构上没有按钮；absent 记录没有存
        * Artifact → 明确说明而非一个必然失败的按钮。
        */}
      {row.observed &&
        (row.observed.artifactStatus === 'absent' ? (
          <p className="journey-evidence-file__absent">{evidenceT.artifactAbsent}</p>
        ) : (
          artifactFetchTarget(props.journeyId, props.endSnapshotId, row) && (
            <div className="journey-evidence-file__actions">
              <button
                type="button"
                className="button button--ghost journey-evidence-file__view"
                onClick={() => {
                  const target = artifactFetchTarget(
                    props.journeyId,
                    props.endSnapshotId,
                    row
                  )
                  if (target) props.onView(target)
                }}
              >
                {evidenceT.viewArtifact}
              </button>
            </div>
          )
        ))}
    </li>
  )
}
