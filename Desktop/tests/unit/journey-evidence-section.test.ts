import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type {
  JourneyDetail,
  JourneyEventDTO,
  JourneyEvidenceSnapshot,
  JourneyEvidenceFile
} from '@shared/contracts'
import { JOURNEY_DETAIL_KEY } from '@shared/contracts'
import {
  INITIAL_EVIDENCE_LOAD_STATE,
  type JourneyEvidenceLoadState
} from '../../src/renderer/src/features/records/journey-evidence-view'
import { canvasEvidenceSectionView } from '../../src/renderer/src/features/canvas/journey-evidence-section'

/**
 * P6：Canvas Journey Inspector 的 Workspace Evidence 区域视图（纯函数，零 React）。
 *
 * 覆盖任务第六节九类场景中可在纯函数层验证的部分：
 * 1. 有 Workspace Evidence 的 Journey；2. 没有 Evidence 的旧 Journey；
 * 3. 读取失败（捕获失败 / 被省略）不与「没有证据」混同；
 * 5. 不属于当前 Journey 的 snapshotId/fileId（越权在 main 侧
 *    `journey-artifact-persistence.test.ts` 已断言，这里覆盖「选中事件
 *    不属于本 Journey」的视图兜底）；6. 快速切换 Journey 的竞态由
 *    P5.1 loader 序号守卫承担（`journey-evidence-view.test.ts` 已有），
 *    这里验证视图函数本身只吃「已收敛的状态」；7. Canvas 与 Records
 *    展示一致性（同一渲染组件 + 同一分类纯函数，源码级断言）。
 *
 * 4（Diff 正常读取）/ 8（双主题）/ 9（中英文）分别在
 * `journey-artifact-view.test.ts`（控制器）与样式 / i18n 静态断言覆盖。
 */

// MARK: - 夹具（与 journey-evidence-view.test.ts 同构）

function makeEvent(sequence: number, overrides: Partial<JourneyEventDTO> = {}): JourneyEventDTO {
  return {
    id: randomUUID(),
    journey_id: randomUUID(),
    sequence,
    event_type: 'execution',
    role: 'agent',
    status: 'completed',
    title: '执行',
    summary: '',
    content: '',
    reason: '',
    source_agent: 'codex',
    model: 'gpt',
    evidence_level: 'agent_reported',
    occurred_at: 1,
    updated_at: 1,
    metadata: null,
    ...overrides
  }
}

function makeFile(path: string, overrides: Partial<JourneyEvidenceFile> = {}): JourneyEvidenceFile {
  return {
    id: randomUUID(),
    repo_relative_path: path,
    change_kind: 'modified',
    status_origin: 'worktree',
    content_hash_before: 'hash-before',
    content_hash_after: 'hash-after',
    pre_existing_dirty: false,
    head_moved: false,
    rename_from_path: null,
    insertions: 3,
    deletions: 1,
    line_ranges: null,
    artifact_kind: 'diff',
    artifact_status: 'available',
    artifact_omission: null,
    observation_status: 'changed',
    attribution: null,
    attribution_confidence: null,
    ...overrides
  }
}

function makeSnapshot(
  type: 'execution_start' | 'execution_end',
  eventId: string | null,
  overrides: Partial<JourneyEvidenceSnapshot> = {}
): JourneyEvidenceSnapshot {
  return {
    id: randomUUID(),
    journey_id: randomUUID(),
    workspace_id: randomUUID(),
    execution_event_id: eventId,
    snapshot_type: type,
    trigger_key: `${type}:${eventId ?? 'x'}`,
    capture_status: 'ok',
    comparison_status: type === 'execution_end' ? 'complete' : 'not_applicable',
    error_code: null,
    captured_at: 1_000,
    repository_identity: 'a'.repeat(32),
    repository_root_identifier: 'repo#aaaaaa',
    branch: 'main',
    head_sha: 'head-1',
    tree_sha: 'b'.repeat(40),
    index_state_hash: 'c'.repeat(64),
    worktree_state_hash: 'd'.repeat(64),
    is_git: true,
    is_worktree: true,
    is_submodule: false,
    has_unborn_head: false,
    counts: { tracked: 2, staged: 0, unstaged: 1, untracked: 0, ignored: 0 },
    changed_files_count: 0,
    insertions: 0,
    deletions: 0,
    files: [],
    ...overrides
  }
}

function detailOf(...events: JourneyEventDTO[]): Pick<JourneyDetail, 'events'> {
  return { events }
}

function loaded(snapshots: readonly JourneyEvidenceSnapshot[]): JourneyEvidenceLoadState {
  return { status: 'loaded', seq: 1, evidence: { journey_id: randomUUID(), snapshots: [...snapshots] } }
}

const REPO_ROOT = join(__dirname, '../..')
const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf8')

// MARK: - 五态判别

describe('canvasEvidenceSectionView：五态绝不互相顶替', () => {
  it('loading → loading（读取中不显示成「没有证据」）', () => {
    const view = canvasEvidenceSectionView(INITIAL_EVIDENCE_LOAD_STATE, detailOf(), null)
    expect(view).toEqual({ kind: 'loading' })
  })

  it('failed → failed（查询失败可重试，绝不伪装成「确实没有证据」）', () => {
    const view = canvasEvidenceSectionView({ status: 'failed', seq: 2 }, detailOf(makeEvent(1)), null)
    expect(view).toEqual({ kind: 'failed' })
  })

  it('loaded + 未选中事件 → no-selection（提示先选事件，而不是空证据）', () => {
    const view = canvasEvidenceSectionView(loaded([]), detailOf(makeEvent(1)), null)
    expect(view).toEqual({ kind: 'no-selection' })
  })

  it('选中事件不属于本 Journey（快速切换后的残留 id）→ no-detail，不给任何数据', () => {
    const event = makeEvent(1)
    const view = canvasEvidenceSectionView(loaded([]), detailOf(event), randomUUID())
    expect(view).toEqual({ kind: 'no-detail' })
  })
})

describe('canvasEvidenceSectionView：有 Workspace Evidence 的 Journey', () => {
  it('观察到文件 → evidence；fileRows 归因与计数来自共享分类纯函数', () => {
    const event = makeEvent(1)
    const start = makeSnapshot('execution_start', event.id)
    const end = makeSnapshot('execution_end', event.id, {
      files: [makeFile('src/a.ts'), makeFile('src/b.ts', { change_kind: 'added' })]
    })
    // confirmed 的语义要求观察窗口完整 = start + end 都在（缺基线只能 unconfirmed）。
    const view = canvasEvidenceSectionView(loaded([start, end]), detailOf(event), event.id)
    expect(view.kind).toBe('evidence')
    if (view.kind !== 'evidence') return
    // 事件无 Agent 报告 → 两行均为 observed_only（仅系统观察到）。
    expect(view.view.fileRows).toHaveLength(2)
    expect(view.view.fileRows.every((row) => row.attribution === 'observed_only')).toBe(true)
    expect(view.view.counts.observed).toBe(2)
    expect(view.view.counts.reported).toBe(0)
    // 观察窗口完整的结束快照 → 置信度 confirmed，无空态。
    expect(view.view.confidence).toBe('confirmed')
    expect(view.view.emptyKind).toBe('none')
  })

  it('Agent 报告与观察都有的同一文件 → reported_and_observed（匹配而非重复两行）', () => {
    const event = makeEvent(1, {
      metadata: {
        [JOURNEY_DETAIL_KEY]: {
          version: 1,
          changes: [
            {
              file_path: 'src/a.ts',
              change_type: 'modified',
              change_summary: '调整处理逻辑',
              before_behavior: '同步',
              after_behavior: '分批',
              why_this_location: '该模块拥有这条数据通路的处理规则'
            }
          ]
        }
      }
    })
    const end = makeSnapshot('execution_end', event.id, { files: [makeFile('src/a.ts')] })
    const view = canvasEvidenceSectionView(loaded([end]), detailOf(event), event.id)
    expect(view.kind).toBe('evidence')
    if (view.kind !== 'evidence') return
    expect(view.view.fileRows).toHaveLength(1)
    expect(view.view.fileRows[0].attribution).toBe('reported_and_observed')
    expect(view.view.counts.matched).toBe(1)
  })

  it('观察窗口完整但零文件变化 → emptyKind=complete（才允许说「未发现净变化」）', () => {
    const event = makeEvent(1)
    const start = makeSnapshot('execution_start', event.id)
    const end = makeSnapshot('execution_end', event.id)
    const view = canvasEvidenceSectionView(loaded([start, end]), detailOf(event), event.id)
    expect(view.kind).toBe('evidence')
    if (view.kind !== 'evidence') return
    expect(view.view.emptyKind).toBe('complete')
  })
})

describe('canvasEvidenceSectionView：没有 Evidence 的旧 Journey', () => {
  it('零快照 → no-evidence（整条 Journey 未采集证据，明确表达而非笼统无详情）', () => {
    const event = makeEvent(1)
    const view = canvasEvidenceSectionView(loaded([]), detailOf(event), event.id)
    // 分类纯函数按设计跳过「既无报告也无窗口」的事件 → 整条零快照时给明确空态。
    expect(view).toEqual({ kind: 'no-evidence' })
  })

  it('有快照但本事件既无报告也无观察窗口 → event-not-captured（不给历史事件灌水）', () => {
    const captured = makeEvent(1)
    const other = makeEvent(2)
    const end = makeSnapshot('execution_end', captured.id, { files: [makeFile('src/a.ts')] })
    const view = canvasEvidenceSectionView(loaded([end]), detailOf(captured, other), other.id)
    expect(view).toEqual({ kind: 'event-not-captured' })
  })

  it('结束快照捕获失败（comparison 未完成）→ 不给出完整结论', () => {
    const event = makeEvent(1)
    const end = makeSnapshot('execution_end', event.id, {
      capture_status: 'failed',
      comparison_status: 'failed',
      error_code: 'git_unavailable'
    })
    const view = canvasEvidenceSectionView(loaded([end]), detailOf(event), event.id)
    expect(view.kind).toBe('evidence')
    if (view.kind !== 'evidence') return
    expect(view.view.emptyKind).not.toBe('complete')
  })

  it('Artifact 被省略（over_budget）仍算「观察到了变化」，只是正文不可读', () => {
    const event = makeEvent(1)
    const end = makeSnapshot('execution_end', event.id, {
      files: [
        makeFile('big.log', {
          artifact_kind: 'over_budget',
          artifact_status: 'omitted',
          artifact_omission: 'file_budget'
        })
      ]
    })
    const view = canvasEvidenceSectionView(loaded([end]), detailOf(event), event.id)
    expect(view.kind).toBe('evidence')
    if (view.kind !== 'evidence') return
    const row = view.view.fileRows[0]
    // 关键语义：正文省略 ≠ 没有变化——该行仍是 observed_only 的已确认观察。
    expect(row.attribution).toBe('observed_only')
    expect(row.observed?.artifactStatus).toBe('omitted')
    expect(row.observed?.artifactOmission).toBe('file_budget')
  })
})

// MARK: - Canvas / Records 一致性（源码级，防未来漂移）

describe('Canvas 与 Records 证据展示一致性', () => {
  it('两处使用同一渲染组件 JourneyEvidenceSummary（同一文件导出）', () => {
    const shared = read('src/renderer/src/features/records/JourneyEvidenceRows.tsx')
    const inspector = read('src/renderer/src/features/canvas/JourneyInspectorBody.tsx')
    const detail = read('src/renderer/src/features/records/JourneyDetail.tsx')

    // 共享文件导出三个组件（Summary / FileRow / UndeterminedRow）。
    expect(shared).toContain('export function JourneyEvidenceSummary')
    expect(shared).toContain('export function EvidenceFileRow')
    expect(shared).toContain('export function EvidenceUndeterminedRow')
    // 两个入口都从共享文件导入 Summary（不各自内联一份实现）。
    expect(inspector).toContain("from '../records/JourneyEvidenceRows'")
    expect(detail).toContain("from './JourneyEvidenceRows'")
    // JourneyDetail 内不再残留内联定义（防回退成两份实现）。
    expect(detail).not.toContain('function JourneyEvidenceSummary')
  })

  it('两处都复用 P5.1 分类纯函数与 P5.2 DiffViewer（不写第二套算法/渲染）', () => {
    const inspector = read('src/renderer/src/features/canvas/JourneyInspectorBody.tsx')
    expect(inspector).toContain('createJourneyEvidenceLoader')
    expect(inspector).toContain('canvasEvidenceSectionView')
    expect(inspector).toContain("from '../records/DiffViewer'")
    // 读取必须经 renderer api 封装（IPC），不得直接碰文件系统 / git。
    expect(inspector).toContain('api.agentJourneys.evidence(')
    expect(inspector).toContain('api.agentJourneys.evidenceArtifact(')
    expect(inspector).not.toContain('node:fs')
    expect(inspector).not.toContain('child_process')
    expect(inspector).not.toContain('execSync')
  })

  it('区域标题键在中英两套文案中都存在（界面语言切换不出现原始 key）', () => {
    const zh = read('src/renderer/src/i18n/messages/zh-CN/canvas.ts')
    const en = read('src/renderer/src/i18n/messages/en-US/canvas.ts')
    expect(zh).toContain('evidenceSection:')
    expect(en).toContain('evidenceSection:')
  })
})
