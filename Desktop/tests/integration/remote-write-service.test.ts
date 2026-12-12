import { testLease } from '../helpers/execution-lease'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RecordDraft } from '@shared/contracts/entities/records'
import { ApplicationEvents } from '../../src/main/application/events/application-events'
import { RecordService } from '../../src/main/application/records/record-service'
import {
  RemoteWriteService,
  isUpdatePatchApplied,
  sameTagSet
} from '../../src/main/application/remote-write/remote-write-service'
import type { ToolServices } from '../../src/main/application/mcp-tools/tool-services'
import { runClaimedWriteOperation } from '../../src/main/application/mcp-tools/write-operation-runner'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import {
  approveProposal,
  claimForExecution,
  createProposal,
  findActiveDuplicate,
  getProposal,
  markOutcomeUnknown
} from '../../src/main/database/repositories/mcp-write-operations'
import { digestParams } from '../../src/main/database/repositories/mcp-idempotency'

/**
 * Remote 写入提案（P2-A）的真实 SQLite 集成测试。
 *
 * ## 依赖说明（哪些是 Mock）
 *
 * - `records` 是**真实** `RecordService`：URL 规范化、标签归属、乐观锁、
 *   change_log 全部走生产代码。
 * - `ToolServices` 的其余五项填 `null` 占位：`create_record` /
 *   `update_record` / `create_tag` 三个 Handler 只碰 `records`，把它们拖进来
 *   要装配 AgentJourney / WorkspaceEvidence 一整套，对这几个用例没有价值。
 *   这是**唯一**的替身，不影响被测路径。
 * - Cloud / Grant 撤销状态：用 `grantGuard` 注入，生产接线在 P2-B。
 */
let dir: string
let handle: DatabaseHandle

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brewphase-remote-write-'))
  handle = openDatabase(join(dir, 'test.db'))
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

const GRANT = 'grant-r2k15'
const CLIENT = 'client-r2k15'

function makeHarness(options: {
  clock?: { value: number }
  ttlMs?: number
  grantGuard?: () => import('../../src/main/remote/remote-write-guard').RemoteWriteGuardResult
  onProposal?: (proposal: unknown) => void
} = {}) {
  const events = new ApplicationEvents()
  const records = new RecordService(handle.db, handle.deviceId, events, () => {})
  // 只有 records 是真的；其余三项工具不会碰（见文件头说明）。
  const services = {
    records,
    coffee: null,
    canvas: null,
    workContexts: null,
    personalDirection: null,
    agentJourneys: null
  } as unknown as ToolServices
  const clock = options.clock
  const service = new RemoteWriteService(handle.db, handle.deviceId, events, services, {
    now: clock ? () => clock.value : undefined,
    ttlMs: options.ttlMs,
    // P2-B2B-2 起 guard 是必填依赖：测试默认放行是**显式测试意图**
    // （本文件验证提案/执行语义，不验证生产授权；生产默认放行已移除）。
    grantGuard: options.grantGuard ?? (() => ({ ok: true as const })),
    writePolicy: () => ({ known: true, enabled: true, epoch: 0, source: 'cloud' as const }),
    onProposal: options.onProposal as never
  })
  return { service, records, events }
}

function draft(overrides: Partial<RecordDraft> = {}): RecordDraft {
  return {
    carrier: 'text',
    title: '既有记录',
    note: '原始正文',
    urlString: '',
    canonicalURL: null,
    platformContentID: null,
    provider: 'generic',
    sourceName: '',
    authorName: '',
    summary: '',
    mediaPath: null,
    previewPath: null,
    tagIds: [],
    ...overrides
  }
}

function countRecords(): number {
  return (handle.sqlite.prepare('select count(*) as n from records').get() as { n: number }).n
}

function countTags(): number {
  return (handle.sqlite.prepare('select count(*) as n from record_tags').get() as { n: number }).n
}

const createRecordParams = {
  carrier: 'text',
  title: 'R2K15 记录',
  note: '来自 AI 的正文',
  idempotency_key: 'idem-r2k15-1'
}

describe('提案生命周期', () => {
  it('1. 创建提案：持久化为 pending_approval，并展示解析后的字段', () => {
    const { service } = makeHarness()
    const result = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: createRecordParams
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.proposal.status).toBe('pending_approval')
    expect(result.proposal.headline).toBe('新建记录')
    expect(result.proposal.fields.some((field) => field.label === '标题')).toBe(true)
    expect(getProposal(handle.db, result.proposal.proposalId)?.status).toBe('pending_approval')
    expect(service.list()).toHaveLength(1)
  })

  it('2. 同 proposal 重复创建：幂等返回，不产生第二行', () => {
    const { service } = makeHarness()
    const first = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: createRecordParams,
      proposalId: 'p-fixed'
    })
    const second = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: createRecordParams,
      proposalId: 'p-fixed'
    })

    expect(first.ok && second.ok).toBe(true)
    if (!second.ok) return
    expect(second.deduped).toBe(true)
    expect(
      (handle.sqlite.prepare('select count(*) as n from mcp_write_operations').get() as { n: number })
        .n
    ).toBe(1)
  })

  it('2b. 同 proposal id 但参数不同 → PROPOSAL_CONFLICT（不允许静默替换）', () => {
    const { service } = makeHarness()
    service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: createRecordParams,
      proposalId: 'p-fixed'
    })
    const conflict = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: { ...createRecordParams, title: '被换掉的标题' },
      proposalId: 'p-fixed'
    })

    expect(conflict.ok).toBe(false)
    if (conflict.ok) return
    expect(conflict.code).toBe('PROPOSAL_CONFLICT')
  })

  it('3. 用户确认后写入，且记录内容来自解析后的参数', () => {
    const { service } = makeHarness()
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: createRecordParams
    })
    expect(proposed.ok).toBe(true)
    if (!proposed.ok) return

    const decision = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    expect(decision.kind).toBe('executed')
    expect(countRecords()).toBe(1)

    const row = handle.sqlite
      .prepare('select title, note from records')
      .get() as { title: string; note: string }
    expect(row.title).toBe('R2K15 记录')
    expect(row.note).toBe('来自 AI 的正文')

    const stored = getProposal(handle.db, proposed.proposal.proposalId)!
    expect(stored.status).toBe('succeeded')
    expect(stored.entityType).toBe('record')
    expect(stored.resultDigest).toMatch(/^[0-9a-f]{64}$/)
  })

  it('4. 用户拒绝：状态为 rejected，且没有任何业务写入', () => {
    const { service } = makeHarness()
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: createRecordParams
    })
    if (!proposed.ok) throw new Error('propose failed')

    const decision = service.reject(proposed.proposal.proposalId)
    expect(decision.kind).toBe('rejected')
    expect(countRecords()).toBe(0)
    expect(getProposal(handle.db, proposed.proposal.proposalId)!.status).toBe('rejected')

    // 拒绝之后不能再执行
    const after = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    expect(after.kind).toBe('refused')
    if (after.kind === 'refused') expect(after.code).toBe('REJECTED')
    expect(countRecords()).toBe(0)
  })

  it('5. 超过 TTL 后确认被拒，并落为 expired', () => {
    const clock = { value: 1_000_000 }
    const { service } = makeHarness({ clock, ttlMs: 1000 })
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: createRecordParams
    })
    if (!proposed.ok) throw new Error('propose failed')

    clock.value += 5000
    const decision = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))

    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('EXPIRED')
    expect(getProposal(handle.db, proposed.proposal.proposalId)!.status).toBe('expired')
    expect(countRecords()).toBe(0)
  })

  it('6. 重复点击确认：第二次返回 replayed，只写一条', () => {
    const { service } = makeHarness()
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: createRecordParams
    })
    if (!proposed.ok) throw new Error('propose failed')

    const first = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    const second = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))

    expect(first.kind).toBe('executed')
    expect(second.kind).toBe('replayed')
    if (second.kind === 'replayed') {
      expect(second.entityId).toBe(first.kind === 'executed' ? first.entityId : null)
    }
    expect(countRecords()).toBe(1)
  })

  it('7. Grant 已撤销时确认被拒，不写入，提案作废', () => {
    const { service } = makeHarness({ grantGuard: () => ({ ok: false as const, reason: 'revoked' as const }) })
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: createRecordParams
    })
    if (!proposed.ok) throw new Error('propose failed')

    const decision = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('GRANT_REVOKED')
    expect(countRecords()).toBe(0)
    expect(getProposal(handle.db, proposed.proposal.proposalId)!.status).toBe('expired')
  })

  it('7b. 授权上下文不可用（断线）→ AUTHORIZATION_UNAVAILABLE（不是 GRANT_REVOKED），提案不误标', () => {
    const { service } = makeHarness({
      grantGuard: () => ({ ok: false as const, reason: 'context_not_ready' as const })
    })
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: createRecordParams
    })
    if (!proposed.ok) throw new Error('propose failed')

    const decision = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('AUTHORIZATION_UNAVAILABLE')
    expect(countRecords()).toBe(0)
    // 「无法确认」不改状态——与 policyRefusal 的纪律一致（瞬时断线，重连后仍可确认）。
    expect(getProposal(handle.db, proposed.proposal.proposalId)!.status).toBe('pending_approval')
  })

  it('8. 请求体里的 confirm / approved / auto_approve 不能替代用户确认', () => {
    const { service } = makeHarness()
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: {
        ...createRecordParams,
        confirm: true,
        approved: true,
        auto_approve: true
      }
    })

    // P2-B2B-2：Remote 边界改 strict 后，这些字段在入口就被拒绝——
    // 比原来的「静默剥离」更强：连提案都不会创建，业务表当然零行。
    expect(proposed.ok).toBe(false)
    if (!proposed.ok) expect(proposed.code).toBe('VALIDATION_ERROR')
    expect(countRecords()).toBe(0)
  })

  it('9. 进程重启后，上一轮的待确认提案被作废（正文不在库里）', () => {
    const first = makeHarness()
    const proposed = first.service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: createRecordParams
    })
    if (!proposed.ok) throw new Error('propose failed')

    // 新的 Service 实例 = 新进程：内存里的 payload 没了。
    const second = makeHarness()
    const recovery = second.service.recoverOnStartup()
    expect(recovery.expired).toContain(proposed.proposal.proposalId)
    expect(getProposal(handle.db, proposed.proposal.proposalId)!.status).toBe('expired')

    const decision = second.service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('EXPIRED')
    expect(countRecords()).toBe(0)
  })
})

describe('create_record', () => {
  it('10. 正常创建链接记录：URL 由服务端规范化', () => {
    const { service } = makeHarness()
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: {
        carrier: 'link',
        title: '一篇文章',
        url: 'https://example.com/post?utm_source=x',
        idempotency_key: 'idem-link-1'
      }
    })
    if (!proposed.ok) throw new Error(proposed.message)

    const decision = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    expect(decision.kind).toBe('executed')
    const row = handle.sqlite
      .prepare('select carrier, url_string, canonical_url from records')
      .get() as { carrier: string; url_string: string; canonical_url: string | null }
    expect(row.carrier).toBe('link')
    expect(row.url_string).toBe('https://example.com/post?utm_source=x')
    expect(row.canonical_url).toContain('example.com/post')
  })

  it('11. 同 proposal 重放：不重复创建', () => {
    const { service } = makeHarness()
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: createRecordParams,
      proposalId: 'p-replay'
    })
    if (!proposed.ok) throw new Error('propose failed')

    service.confirm('p-replay', testLease(handle.db, 'p-replay', handle.deviceId))
    const again = service.confirm('p-replay', testLease(handle.db, 'p-replay', handle.deviceId))

    expect(again.kind).toBe('replayed')
    expect(countRecords()).toBe(1)
  })

  it('12. 不同 proposal 保存同一 URL：允许（用户主动再存一遍）', () => {
    const { service } = makeHarness()
    const params = {
      carrier: 'link',
      title: '同一篇',
      url: 'https://example.com/same',
      idempotency_key: 'idem-a'
    }
    const a = service.propose({ grantId: GRANT, clientId: CLIENT, toolName: 'create_record', params, proposalId: 'p-a' })
    if (!a.ok) throw new Error('propose a failed')
    service.confirm('p-a', testLease(handle.db, 'p-a', handle.deviceId))

    // 同一次逻辑操作被客户端重发：参数（含 idempotency_key）相同，只是新提案。
    const b = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params,
      proposalId: 'p-b'
    })
    if (!b.ok) throw new Error('propose b failed')
    // 120 秒窗口只提示，不拦。
    expect(b.proposal.warnings.join()).toContain('完全相同')
    const decision = service.confirm('p-b', testLease(handle.db, 'p-b', handle.deviceId))
    expect(decision.kind).toBe('executed')
    expect(countRecords()).toBe(2)
  })

  it('13. 无效 URL：确认时被业务规则拒绝，零写入', () => {
    const { service } = makeHarness()
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: { carrier: 'link', title: '坏链接', url: '不是网址', idempotency_key: 'idem-bad' }
    })
    if (!proposed.ok) throw new Error('propose failed')

    const decision = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('VALIDATION_ERROR')
    expect(countRecords()).toBe(0)
    expect(getProposal(handle.db, proposed.proposal.proposalId)!.status).toBe('failed')
  })

  it('14. 非法 tag 归属：提出时给出警告，确认时拒绝且零写入', () => {
    const { service } = makeHarness()
    const bogus = '00000000-0000-4000-8000-000000000000'
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: { ...createRecordParams, tag_ids: [bogus] }
    })
    if (!proposed.ok) throw new Error('propose failed')
    expect(proposed.proposal.warnings.join()).toContain('不存在')

    const decision = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') {
      expect(decision.code).toBe('MISSING_REFERENCE')
      expect(decision.message).toContain('unknown tag')
    }
    expect(countRecords()).toBe(0)
  })

  it('15. 业务写入抛错时整体回滚：记录与操作状态一起回退', () => {
    const { service } = makeHarness()
    const tag = '11111111-1111-4111-8111-111111111111'
    handle.sqlite
      .prepare('insert into record_tags (id,name,created_at) values (?,?,1)')
      .run(tag, '测试')
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: { ...createRecordParams, tag_ids: [tag] }
    })
    if (!proposed.ok) throw new Error('propose failed')

    // 提案与执行之间，标签被删掉（模拟另一条链路的状态变化）。
    handle.sqlite.prepare('delete from record_tags where id = ?').run(tag)

    const decision = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('MISSING_REFERENCE')
    expect(countRecords()).toBe(0)
    expect(getProposal(handle.db, proposed.proposal.proposalId)!.status).toBe('failed')
  })
})

describe('update_record', () => {
  function seed(service: RecordService, title = '原始标题'): { id: string; updatedAt: number } {
    const item = service.createFromDraft(draft({ title, note: '原始正文' }))
    return { id: item.id, updatedAt: item.updatedAt }
  }

  it('16. 正常更新标题', () => {
    const { service, records } = makeHarness()
    const target = seed(records)

    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'update_record',
      params: {
        record_id: target.id,
        expected_updated_at: target.updatedAt,
        patch: { title: '新标题' }
      }
    })
    if (!proposed.ok) throw new Error(proposed.message)
    expect(proposed.proposal.headline).toBe('修改记录')

    const decision = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    expect(decision.kind).toBe('executed')
    const row = handle.sqlite.prepare('select title from records where id = ?').get(target.id) as {
      title: string
    }
    expect(row.title).toBe('新标题')
  })

  it('17. 同 proposal 重放：不重复写', () => {
    const { service, records } = makeHarness()
    const target = seed(records)
    service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'update_record',
      params: { record_id: target.id, expected_updated_at: target.updatedAt, patch: { title: 'A' } },
      proposalId: 'p-upd'
    })
    const first = service.confirm('p-upd', testLease(handle.db, 'p-upd', handle.deviceId))
    const second = service.confirm('p-upd', testLease(handle.db, 'p-upd', handle.deviceId))

    expect(first.kind).toBe('executed')
    expect(second.kind).toBe('replayed')
  })

  it('18. 乐观锁冲突：目标未达成时返回 STALE_RECORD，且不改数据', () => {
    const { service, records } = makeHarness()
    const target = seed(records)

    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'update_record',
      params: {
        record_id: target.id,
        expected_updated_at: target.updatedAt,
        patch: { title: '我想要的标题' }
      }
    })
    if (!proposed.ok) throw new Error('propose failed')

    // 另一个人改了别的字段 → updated_at 变了，但目标标题没达成。
    records.updateFromDraft(target.id, draft({ title: '别人改的标题', note: '别人改的正文' }))

    const decision = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('STALE_RECORD')

    const row = handle.sqlite.prepare('select title from records where id = ?').get(target.id) as {
      title: string
    }
    expect(row.title).toBe('别人改的标题')
  })

  it('19. already_applied：数据已达标但无法证明是本请求写的', () => {
    const { service, records } = makeHarness()
    const target = seed(records)

    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'update_record',
      params: {
        record_id: target.id,
        expected_updated_at: target.updatedAt,
        patch: { title: '共同目标' }
      }
    })
    if (!proposed.ok) throw new Error('propose failed')

    // 别人先改成了同样的值。
    records.updateFromDraft(target.id, draft({ title: '共同目标', note: '原始正文' }))

    const decision = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    expect(decision.kind).toBe('already_applied')
    expect(decision.kind).not.toBe('replayed')
    if (decision.kind === 'already_applied') expect(decision.entityId).toBe(target.id)
  })

  it('20. 多字段 patch 只满足一部分 → STALE_RECORD（不能算达标）', () => {
    const { service, records } = makeHarness()
    const target = seed(records)

    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'update_record',
      params: {
        record_id: target.id,
        expected_updated_at: target.updatedAt,
        patch: { title: '目标标题', note: '目标正文' }
      }
    })
    if (!proposed.ok) throw new Error('propose failed')

    records.updateFromDraft(target.id, draft({ title: '目标标题', note: '不是目标正文' }))

    const decision = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('STALE_RECORD')
  })

  it('21. 空字符串是「清空」，与缺省（不改）语义不同；null 直接被 schema 拒绝', () => {
    const { service, records } = makeHarness()
    const target = seed(records)

    // 清空标题：已经为空时算达标
    const clearing = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'update_record',
      params: { record_id: target.id, expected_updated_at: target.updatedAt, patch: { title: '' } },
      proposalId: 'p-clear'
    })
    if (!clearing.ok) throw new Error('propose failed')
    records.updateFromDraft(target.id, draft({ title: '', note: '原始正文' }))
    const decision = service.confirm('p-clear', testLease(handle.db, 'p-clear', handle.deviceId))
    expect(decision.kind).toBe('already_applied')

    // null 不是合法 patch 值
    const withNull = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'update_record',
      params: {
        record_id: target.id,
        expected_updated_at: target.updatedAt,
        patch: { note: null }
      },
      proposalId: 'p-null'
    })
    expect(withNull.ok).toBe(false)
    if (!withNull.ok) expect(withNull.code).toBe('VALIDATION_ERROR')
  })

  it('22. tag 集合按集合比较，不看数组顺序', () => {
    const { service, records } = makeHarness()
    const tagA = '22222222-2222-4222-8222-222222222222'
    const tagB = '33333333-3333-4333-8333-333333333333'
    const insert = handle.sqlite.prepare('insert into record_tags (id,name,created_at) values (?,?,1)')
    insert.run(tagA, 'A')
    insert.run(tagB, 'B')

    const target = seed(records)
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'update_record',
      params: {
        record_id: target.id,
        expected_updated_at: target.updatedAt,
        patch: { tag_ids: [tagA, tagB] }
      }
    })
    if (!proposed.ok) throw new Error('propose failed')

    // 另一条链路写入了同样的集合，只是顺序相反。
    records.updateFromDraft(target.id, draft({ title: '原始标题', note: '原始正文', tagIds: [tagB, tagA] }))

    expect(sameTagSet([tagA, tagB], [tagB, tagA])).toBe(true)
    const decision = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    expect(decision.kind).toBe('already_applied')
  })

  it('23. 确认前别人改过记录 → 冲突且不覆盖对方修改', () => {
    const { service, records } = makeHarness()
    const target = seed(records)
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'update_record',
      params: {
        record_id: target.id,
        expected_updated_at: target.updatedAt,
        patch: { note: 'AI 的正文' }
      }
    })
    if (!proposed.ok) throw new Error('propose failed')

    records.updateFromDraft(target.id, draft({ title: '原始标题', note: '用户手改的正文' }))

    const decision = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('STALE_RECORD')
    const row = handle.sqlite.prepare('select note from records where id = ?').get(target.id) as {
      note: string
    }
    expect(row.note).toBe('用户手改的正文')
  })
})

describe('create_tag', () => {
  it('24. 正常创建标签', () => {
    const { service } = makeHarness()
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_tag',
      params: { name: 'R2K15 标签' }
    })
    if (!proposed.ok) throw new Error(proposed.message)

    const decision = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    expect(decision.kind).toBe('executed')
    expect(countTags()).toBe(1)
  })

  it('25. 同 proposal 重放：不重复建标签', () => {
    const { service } = makeHarness()
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_tag',
      params: { name: '重复标签' },
      proposalId: 'p-tag'
    })
    if (!proposed.ok) throw new Error('propose failed')

    service.confirm('p-tag', testLease(handle.db, 'p-tag', handle.deviceId))
    const again = service.confirm('p-tag', testLease(handle.db, 'p-tag', handle.deviceId))
    expect(again.kind).toBe('replayed')
    expect(countTags()).toBe(1)
  })

  it('26. 同名标签已存在：返回既有标签，不新增行', () => {
    const { service } = makeHarness()
    service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_tag',
      params: { name: '既有标签' },
      proposalId: 'p-tag-1'
    })
    const first = service.confirm('p-tag-1', testLease(handle.db, 'p-tag-1', handle.deviceId))
    if (first.kind !== 'executed') throw new Error('first failed')

    service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_tag',
      params: { name: '既有标签' },
      proposalId: 'p-tag-2'
    })
    const second = service.confirm('p-tag-2', testLease(handle.db, 'p-tag-2', handle.deviceId))

    expect(second.kind).toBe('executed')
    if (second.kind === 'executed') expect(second.entityId).toBe(first.entityId)
    expect(countTags()).toBe(1)
  })

  it('27. 不同 proposal 同名：业务层保持「返回既有」语义', () => {
    const { service } = makeHarness()
    for (const id of ['p-same-1', 'p-same-2']) {
      service.propose({
        grantId: GRANT,
        clientId: CLIENT,
        toolName: 'create_tag',
        params: { name: '同名' },
        proposalId: id
      })
      expect(service.confirm(id, testLease(handle.db, id, handle.deviceId)).kind).toBe('executed')
    }
    expect(countTags()).toBe(1)
  })
})

describe('权限与安全', () => {
  it('28. 确认通过后、执行前 Grant 被撤销 → 拒绝执行（零写入）', () => {
    let calls = 0
    const { service } = makeHarness({
      grantGuard: () => {
        calls += 1
        // 第一次通过，第二次（执行前）已撤销
        return calls === 1 ? ({ ok: true as const } as const) : ({ ok: false as const, reason: 'revoked' as const } as const)
      }
    })
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: createRecordParams
    })
    if (!proposed.ok) throw new Error('propose failed')

    const decision = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('GRANT_REVOKED')
    expect(countRecords()).toBe(0)
    expect(getProposal(handle.db, proposed.proposal.proposalId)!.status).toBe('failed')
  })

  it('28b. 执行前授权上下文不可用 → 对外 AUTHORIZATION_UNAVAILABLE、库内 EXECUTION_FAILED（CHECK 兼容）', () => {
    let calls = 0
    const { service } = makeHarness({
      grantGuard: () => {
        calls += 1
        // 第一次通过（approve 时），第二次（执行前）上下文不可用（断线）
        return calls === 1 ? ({ ok: true as const } as const) : ({ ok: false as const, reason: 'context_not_ready' as const } as const)
      }
    })
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: createRecordParams
    })
    if (!proposed.ok) throw new Error('propose failed')

    const decision = service.confirm(proposed.proposal.proposalId, testLease(handle.db, proposed.proposal.proposalId, handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('AUTHORIZATION_UNAVAILABLE')
    expect(countRecords()).toBe(0)
    const row = handle.sqlite
      .prepare('select status, last_error_code from mcp_write_operations where proposal_id = ?')
      .get(proposed.proposal.proposalId) as { status: string; last_error_code: string | null }
    expect(row.status).toBe('failed')
    // CHECK 约束不含 AUTHORIZATION_UNAVAILABLE：库内落稳定码 EXECUTION_FAILED（与 LEASE_EXPIRED 同模式）。
    expect(row.last_error_code).toBe('EXECUTION_FAILED')
  })

  it('29. runner 拒绝不匹配的 grant_id', () => {
    createProposal(handle.db, {
      proposalId: 'p-grant',
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      paramsDigest: digestParams(createRecordParams),
      status: 'approved'
    })
    let executed = 0
    const outcome = runClaimedWriteOperation(
      handle.db,
      {
        proposalId: 'p-grant',
        grantId: 'other-grant',
        toolName: 'create_record',
        paramsDigest: digestParams(createRecordParams)
      },
      () => {
        executed += 1
        return { entityType: null, entityId: null, data: null }
      }
    )
    expect(outcome.kind).toBe('not_claimable')
    if (outcome.kind === 'not_claimable') expect(outcome.reason).toBe('grant_mismatch')
    expect(executed).toBe(0)
  })

  it('30. 同 proposal id 不能换客户端（client_id 属于提案，不可被后到者改写）', () => {
    const { service } = makeHarness()
    service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: createRecordParams,
      proposalId: 'p-client'
    })
    const attack = service.propose({
      grantId: GRANT,
      clientId: 'another-client',
      toolName: 'create_record',
      params: createRecordParams,
      proposalId: 'p-client'
    })
    expect(attack.ok).toBe(false)
    if (!attack.ok) expect(attack.code).toBe('PROPOSAL_CONFLICT')
    expect(getProposal(handle.db, 'p-client')!.clientId).toBe(CLIENT)
  })

  it('31. runner 拒绝与提案不一致的 tool_name', () => {
    createProposal(handle.db, {
      proposalId: 'p-tool',
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      paramsDigest: digestParams(createRecordParams),
      status: 'approved'
    })
    const outcome = runClaimedWriteOperation(
      handle.db,
      {
        proposalId: 'p-tool',
        grantId: GRANT,
        toolName: 'create_tag',
        paramsDigest: digestParams(createRecordParams)
      },
      () => ({ entityType: null, entityId: null, data: null })
    )
    expect(outcome.kind).toBe('not_claimable')
    if (outcome.kind === 'not_claimable') expect(outcome.reason).toBe('tool_mismatch')
  })

  it('32. runner 拒绝不匹配的 params_digest', () => {
    createProposal(handle.db, {
      proposalId: 'p-digest',
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      paramsDigest: digestParams(createRecordParams),
      status: 'approved'
    })
    const outcome = runClaimedWriteOperation(
      handle.db,
      {
        proposalId: 'p-digest',
        grantId: GRANT,
        toolName: 'create_record',
        paramsDigest: digestParams({ ...createRecordParams, title: '被改过' })
      },
      () => ({ entityType: null, entityId: null, data: null })
    )
    expect(outcome.kind).toBe('not_claimable')
    if (outcome.kind === 'not_claimable') expect(outcome.reason).toBe('params_mismatch')
  })

  it('33. outcome_unknown 不被自动执行', () => {
    createProposal(handle.db, {
      proposalId: 'p-unknown',
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      paramsDigest: digestParams(createRecordParams),
      status: 'executing'
    })
    const { service } = makeHarness()
    service.recoverOnStartup()
    expect(getProposal(handle.db, 'p-unknown')!.status).toBe('outcome_unknown')

    const decision = service.confirm('p-unknown', testLease(handle.db, 'p-unknown', handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('OUTCOME_UNKNOWN')
    expect(countRecords()).toBe(0)
  })
})

describe('update_record 目标状态判定的纯函数', () => {
  it('isUpdatePatchApplied 只认「全部字段都满足」，patch 为空时返回 false', () => {
    const records = new RecordService(handle.db, handle.deviceId, new ApplicationEvents(), () => {})
    const item = records.createFromDraft(draft({ title: '标题', note: '正文' }))

    expect(isUpdatePatchApplied(handle.db, { record_id: item.id, patch: {} })).toBe(false)
    expect(isUpdatePatchApplied(handle.db, { record_id: item.id, patch: { title: '标题' } })).toBe(true)
    expect(isUpdatePatchApplied(handle.db, { record_id: item.id, patch: { title: '别的' } })).toBe(false)
    expect(
      isUpdatePatchApplied(handle.db, { record_id: item.id, patch: { title: '标题', note: '别的' } })
    ).toBe(false)
    expect(isUpdatePatchApplied(handle.db, { record_id: 'missing', patch: { title: 'x' } })).toBe(
      false
    )
  })
})

/**
 * P2-B2B-5.2.1 —— 并发边界收敛：
 * 1) 有效状态三处同界（get_write_status / confirm / 去重过滤）；
 * 2) 已过期提案不再作为活动项复用；
 * 3) 去重查询 + 创建放进同一个 BEGIN IMMEDIATE。
 */
describe('P2-B2B-5.2.1 过期复用与事务边界', () => {
  const params = { carrier: 'text', title: '5.2.1 边界', idempotency_key: 'idem-521' }

  it('1. 未过期同参数（去重键路径）→ 复用原提案', () => {
    const { service } = makeHarness({ ttlMs: 60_000 })
    const first = service.propose({ grantId: GRANT, clientId: CLIENT, toolName: 'create_record', params })
    const second = service.propose({ grantId: GRANT, clientId: CLIENT, toolName: 'create_record', params })
    expect(first.ok && second.ok).toBe(true)
    if (first.ok && second.ok) {
      expect(second.proposal.proposalId).toBe(first.proposal.proposalId)
      expect(second.deduped).toBe(true)
    }
    expect(
      (handle.sqlite.prepare('select count(*) as n from mcp_write_operations').get() as { n: number }).n
    ).toBe(1)
  })

  it('2. 自然过期后同参数 → 新建提案（旧行 persisted 仍 pending，但有效状态是 expired）', () => {
    const clock = { value: 1_000_000 }
    const { service } = makeHarness({ ttlMs: 120, clock })
    const first = service.propose({ grantId: GRANT, clientId: CLIENT, toolName: 'create_record', params })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const oldId = first.proposal.proposalId

    clock.value += 121 // 越过 TTL
    const second = service.propose({ grantId: GRANT, clientId: CLIENT, toolName: 'create_record', params })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    // 5.2 的误报就在这里：旧行会顶着一个过去的 expires_at 返回 pending_approval。
    expect(second.deduped).toBe(false)
    expect(second.proposal.proposalId).not.toBe(oldId)
    expect(second.proposal.status).toBe('pending_approval')
    expect(second.proposal.expiresAt).toBeGreaterThan(clock.value)

    // 旧提案的持久状态未变（惰性物化），但有效状态查询必须报 expired
    const oldRow = getProposal(handle.db, oldId)
    expect(oldRow?.status).toBe('pending_approval')
    const status = service.getStatus(oldId, { grantId: GRANT, clientId: CLIENT })
    expect(status.ok).toBe(true)
    if (status.ok) expect(status.status).toBe('expired')
    expect(
      (handle.sqlite.prepare('select count(*) as n from mcp_write_operations').get() as { n: number }).n
    ).toBe(2)
  })

  it('3. 显式复用同一个已过期 proposal id → EXPIRED 拒绝，不新建不误报', () => {
    const clock = { value: 2_000_000 }
    const { service } = makeHarness({ ttlMs: 120, clock })
    const first = service.propose({
      grantId: GRANT, clientId: CLIENT, toolName: 'create_record', params, proposalId: 'p-521-expired'
    })
    expect(first.ok).toBe(true)
    clock.value += 121
    const second = service.propose({
      grantId: GRANT, clientId: CLIENT, toolName: 'create_record', params, proposalId: 'p-521-expired'
    })
    expect(second.ok).toBe(false)
    if (!second.ok) {
      expect(second.code).toBe('EXPIRED')
      expect(second.proposalId).toBe('p-521-expired')
    }
    expect(
      (handle.sqlite.prepare('select count(*) as n from mcp_write_operations').get() as { n: number }).n
    ).toBe(1)
  })

  it('4. outcome_unknown 同参数 → 仍拒绝（expires_at=null 不受过期过滤影响）', () => {
    const { service } = makeHarness({ ttlMs: 60_000 })
    const first = service.propose({ grantId: GRANT, clientId: CLIENT, toolName: 'create_record', params })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const id = first.proposal.proposalId
    approveProposal(handle.db, id)
    claimForExecution(handle.db, id)
    markOutcomeUnknown(handle.db, id)

    const second = service.propose({ grantId: GRANT, clientId: CLIENT, toolName: 'create_record', params })
    expect(second.ok).toBe(false)
    if (!second.ok) {
      expect(second.code).toBe('OUTCOME_UNKNOWN')
      expect(second.proposalId).toBe(id)
    }
    expect(
      (handle.sqlite.prepare('select count(*) as n from mcp_write_operations').get() as { n: number }).n
    ).toBe(1)
  })

  it('5. 跨 Grant 隔离：同参数不同 Grant → 各自新提案', () => {
    const { service } = makeHarness({ ttlMs: 60_000 })
    const a = service.propose({ grantId: 'grant-A', clientId: CLIENT, toolName: 'create_record', params })
    const b = service.propose({ grantId: 'grant-B', clientId: CLIENT, toolName: 'create_record', params })
    expect(a.ok && b.ok).toBe(true)
    if (a.ok && b.ok) {
      expect(a.proposal.proposalId).not.toBe(b.proposal.proposalId)
      expect(b.deduped).toBe(false)
    }
  })

  it('6. findActiveDuplicate：过去 expires_at 的 pending/approved 不命中，outcome_unknown（null）命中', () => {
    const now = 5_000_000
    const digestOf = (tag: string) => digestParams({ ...params, tag })
    const insert = handle.sqlite.prepare(
      `insert into mcp_write_operations
       (proposal_id, grant_id, client_id, tool_name, params_digest, status, created_at, updated_at, expires_at)
       values (?, 'g', 'c', 'create_record', ?, ?, 1, 1, ?)`
    )
    // 四行各用自己的 digest，避免触发 outcome_unknown 的优先级排序干扰断言。
    insert.run('row-expired-pending', digestOf('expired-pending'), 'pending_approval', now - 1)
    insert.run('row-expired-approved', digestOf('expired-approved'), 'approved', now - 1)
    insert.run('row-active-pending', digestOf('active-pending'), 'pending_approval', now + 1)
    insert.run('row-unknown', digestOf('unknown'), 'outcome_unknown', null)

    const keyOf = (tag: string) => ({
      grantId: 'g', clientId: 'c', toolName: 'create_record', paramsDigest: digestOf(tag)
    })
    expect(findActiveDuplicate(handle.db, keyOf('expired-pending'), now)).toBeNull()
    expect(findActiveDuplicate(handle.db, keyOf('expired-approved'), now)).toBeNull()
    expect(findActiveDuplicate(handle.db, keyOf('active-pending'), now)?.proposalId).toBe('row-active-pending')
    expect(findActiveDuplicate(handle.db, keyOf('unknown'), now)?.proposalId).toBe('row-unknown')
    // 不带 now（默认 Date.now()）时上面四行的 expires_at 全在过去或 null：
    // 只剩 outcome_unknown 仍被视为「需要核实」的活动项。
    expect(findActiveDuplicate(handle.db, keyOf('active-pending'))).toBeNull()
    expect(findActiveDuplicate(handle.db, keyOf('unknown'))?.proposalId).toBe('row-unknown')
  })

  it(
    '7. 原子性：外部连接持有写锁时 gate 被串行化，拿锁后才能查询与创建',
    () => {
    const { service } = makeHarness({ ttlMs: 60_000 })
    // 第二个连接指向同一个库，先拿写锁并插入一条**同去重键**的活动行（未提交）。
    const other = new Database(join(dir, 'test.db'))
    other.pragma('busy_timeout = 200')
    other.exec('BEGIN IMMEDIATE')
    other
      .prepare(
        `insert into mcp_write_operations
         (proposal_id, grant_id, client_id, tool_name, params_digest, status, created_at, updated_at, expires_at)
         values ('row-from-other', '${GRANT}', '${CLIENT}', 'create_record', ?, 'pending_approval', 1, 1, null)`
      )
      .run(digestParams(params))

    // gate 以 BEGIN IMMEDIATE 开启：INSERT 会等 handle 连接的 busy_timeout（5s）后抛 BUSY。
    // 关键是：查询也发生在**同一个事务里**——如果检查在锁外先跑完了，
    // 这里不会阻塞、而是直接插出第二条同键提案。
    let error: { code?: string } | null = null
    try {
      service.propose({ grantId: GRANT, clientId: CLIENT, toolName: 'create_record', params })
    } catch (e) {
      error = e as { code?: string }
    }
    expect(error?.code).toBe('SQLITE_BUSY')

    // 释放锁后再来一次：去重查询此刻能看到外部提交的行 → 命中去重
    // （payload 缺失 → PAYLOAD_UNAVAILABLE），绝不是插出第二条。
    other.exec('COMMIT')
    const after = service.propose({ grantId: GRANT, clientId: CLIENT, toolName: 'create_record', params })
    expect(after.ok).toBe(false)
    if (!after.ok) expect(after.code).toBe('PAYLOAD_UNAVAILABLE')
    expect(
      (handle.sqlite.prepare('select count(*) as n from mcp_write_operations').get() as { n: number }).n
    ).toBe(1)
    other.close()
    },
    20_000
  )
})

/**
 * P2-B2B-5.3B.1 —— 执行授权的时间边界。
 *
 * 这里测的是**Desktop 侧的判据**：缺 Lease、绑定不符、太晚、以及
 * COMMIT 前最后一道校验。真实 Cloud 签发的 Lease 在 E2E 里验证，
 * 本文件的 Lease 由 `testLease()` 构造（生产路径无法注入）。
 */
describe('P2-B2B-5.3B.1 Lease 时间边界', () => {
  const params = { carrier: 'text', title: '5.3B.1', idempotency_key: 'idem-531' }

  it('runner：beforeCommit 抛错时整笔回滚，提案仍停在 approved', () => {
    const proposalId = 'p-before-commit'
    handle.sqlite
      .prepare(
        `insert into mcp_write_operations
         (proposal_id, grant_id, client_id, tool_name, params_digest, status, created_at, updated_at, expires_at)
         values (?, 'g', 'c', 'create_record', 'd', 'approved', 1, 1, null)`
      )
      .run(proposalId)

    let reached = false
    expect(() =>
      runClaimedWriteOperation(
        handle.db,
        { proposalId, grantId: 'g', toolName: 'create_record', paramsDigest: 'd' },
        () => {
          reached = true
          return { entityType: 'record', entityId: 'r1', data: { ok: true } }
        },
        () => {
          throw new Error('lease gone before commit')
        }
      )
    ).toThrow('lease gone before commit')

    expect(reached).toBe(true)
    const row = getProposal(handle.db, proposalId)
    // 关键：markSucceeded 已经执行过，但事务回滚把它一起撤销了。
    expect(row?.status).toBe('approved')
    expect(row?.entityId).toBeNull()
  })

  it('三个写工具缺 Lease 一律 LEASE_REQUIRED，绝不写入', () => {
    for (const toolName of ['create_record', 'create_tag', 'update_record'] as const) {
      const p = service0(toolName)
      const decision = p.service.confirm(p.proposalId)
      expect(decision.kind).toBe('refused')
      if (decision.kind === 'refused') expect(decision.code).toBe('LEASE_REQUIRED')
      expect(p.service.getStatus(p.proposalId, { grantId: GRANT, clientId: CLIENT })).toMatchObject({ status: 'pending_approval' })
    }
  })

  it('绑定字段逐项不符 → LEASE_INVALID（含跨提案、跨工具、改摘要、改 epoch、改 issuer）', () => {
    const { service, proposalId } = service0('create_record')
    const base = testLease(handle.db, proposalId, handle.deviceId)
    const cases: Array<Partial<typeof base>> = [
      { proposal_id: 'another-proposal' },
      { tool_name: 'create_tag' },
      { params_digest: 'f'.repeat(64) },
      { grant_id: 'grant-someone-else' },
      { client_id: 'client-someone-else' },
      { device_id: 'device-someone-else' },
      { grant_epoch: 99 },
      { audience: 'someone-else' },
      { issuer: 'https://evil.example' }
    ]
    for (const override of cases) {
      const decision = service.confirm(proposalId, { ...base, ...override })
      expect(decision.kind, JSON.stringify(override)).toBe('refused')
      if (decision.kind === 'refused') expect(decision.code).toBe('LEASE_INVALID')
    }
    // 一次都没有执行
    expect(service.getStatus(proposalId, { grantId: GRANT, clientId: CLIENT })).toMatchObject({ status: 'pending_approval' })
  })

  it('已过期的 Lease → LEASE_EXPIRED；剩余不足执行预算 → 同样拒绝', () => {
    const { service, proposalId } = service0('create_record')
    const expired = testLease(handle.db, proposalId, handle.deviceId, { expires_at_ms: Date.now() - 1 })
    const first = service.confirm(proposalId, expired)
    expect(first.kind === 'refused' && first.code).toBe('LEASE_EXPIRED')

    // 剩 100ms：不够「进入事务 + 业务写 + COMMIT」，必须在开事务前就拒。
    const tooLate = testLease(handle.db, proposalId, handle.deviceId, { expires_at_ms: Date.now() + 100 })
    const second = service.confirm(proposalId, tooLate)
    expect(second.kind === 'refused' && second.code).toBe('LEASE_EXPIRED')
    expect(service.getStatus(proposalId, { grantId: GRANT, clientId: CLIENT })).toMatchObject({ status: 'pending_approval' })
  })

  it('终态提案不再申请 Lease（getLeaseContext 返回 null）', () => {
    const { service, proposalId } = service0('create_record')
    service.reject(proposalId)
    expect(service.getLeaseContext(proposalId)).toBeNull()
  })

  it('有效 Lease → executed，且业务行真的落库', () => {
    const { service, proposalId } = service0('create_record')
    const lease = testLease(handle.db, proposalId, handle.deviceId)
    const decision = service.confirm(proposalId, lease)
    expect(decision.kind).toBe('executed')
    expect(
      (handle.sqlite.prepare('select count(*) as n from records').get() as { n: number }).n
    ).toBe(1)
  })

  // 每个用例独立装配：提案内容只在内存，跨用例复用会拿到已消费的 payload。
  function service0(toolName: 'create_record' | 'create_tag' | 'update_record') {
    const { service } = makeHarness({ ttlMs: 60_000 })
    if (toolName === 'update_record') {
      // 更新必须指向一条真实记录：先正经走一遍 create_record。
      const seed = service.propose({
        grantId: GRANT,
        clientId: CLIENT,
        toolName: 'create_record',
        // 唯一键：同一测试里前面的 create_record 已经占用了 params 的形状。
        params: { ...params, idempotency_key: `idem-seed-${Math.random().toString(36).slice(2)}` }
      })
      if (!seed.ok) throw new Error(`seed failed: ${seed.code}`)
      const seedId = seed.proposal.proposalId
      expect(service.confirm(seedId, testLease(handle.db, seedId, handle.deviceId)).kind).toBe(
        'executed'
      )
      const record = handle.sqlite.prepare('select id from records limit 1').get() as { id: string }
      const proposed = service.propose({
        grantId: GRANT,
        clientId: CLIENT,
        toolName,
        params: { record_id: record.id, patch: { title: 'after' } }
      })
      if (!proposed.ok) throw new Error(`propose failed: ${proposed.code}`)
      return { service, proposalId: proposed.proposal.proposalId }
    }
    // 注意：create_tag 的远程 schema 只有 name（`.strict()`，无 idempotency_key）。
    const local = toolName === 'create_tag' ? { name: 'P2B2B531-tag' } : params
    const proposed = service.propose({ grantId: GRANT, clientId: CLIENT, toolName, params: local })
    if (!proposed.ok) throw new Error(`propose failed: ${proposed.code}`)
    return { service, proposalId: proposed.proposal.proposalId }
  }
})

/**
 * P2-B2B-5.6：Service 层的 ACK Outbox 原子性。
 *
 * 单测已经证明「事务里一起写、一起回滚」；这里证明**真实 confirm 路径**
 * 确实在同一个事务里落了待办——而不是实现者忘了接上那个钩子。
 */
describe('ACK Outbox 与业务事务（Service 层）', () => {
  const countOutbox = (): number =>
    (
      handle.sqlite.prepare('select count(*) as n from mcp_ack_outbox').get() as {
        n: number
      }
    ).n

  it('确认执行成功 → 业务、succeeded、outbox 三者同时存在', () => {
    const { service } = makeHarness()
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: createRecordParams
    })
    if (!proposed.ok) throw new Error('propose failed')

    const lease = testLease(handle.db, proposed.proposal.proposalId, handle.deviceId)
    const decision = service.confirm(proposed.proposal.proposalId, lease)
    expect(decision.kind).toBe('executed')
    expect(countRecords()).toBe(1)
    expect(getProposal(handle.db, proposed.proposal.proposalId)!.status).toBe('succeeded')

    const outbox = handle.sqlite
      .prepare('select lease_id, proposal_id, result, operation_status from mcp_ack_outbox')
      .all() as {
      lease_id: string
      proposal_id: string
      result: string
      operation_status: string
    }[]
    expect(outbox).toHaveLength(1)
    expect(outbox[0]).toMatchObject({
      lease_id: lease.lease_id,
      proposal_id: proposed.proposal.proposalId,
      result: 'completed',
      operation_status: 'executed'
    })
  })

  it('执行失败（业务异常）→ 事务回滚：没有业务行，也没有 outbox', () => {
    const { service, records } = makeHarness()
    // 提案时记录还在（propose 会校验引用），确认前删掉——让业务 SQL 在
    // 事务内抛 MISSING_REFERENCE，从而验证「回滚会带走 outbox」。
    const item = records.createFromDraft({
      carrier: 'text',
      title: '稍后删除',
      note: 'x',
      url: '',
      tagIds: []
    } as never)
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'update_record',
      params: { record_id: item.id, patch: { note: 'x' } }
    })
    if (!proposed.ok) throw new Error(proposed.message)
    handle.sqlite.prepare('delete from records where id = ?').run(item.id)

    const decision = service.confirm(
      proposed.proposal.proposalId,
      testLease(handle.db, proposed.proposal.proposalId, handle.deviceId)
    )
    expect(decision.kind).toBe('refused')
    expect(countOutbox()).toBe(0)
    expect(getProposal(handle.db, proposed.proposal.proposalId)!.status).toBe('failed')
  })

  it('重放确认不会新增第二条 outbox（同一 lease 唯一）', () => {
    const { service } = makeHarness()
    const proposed = service.propose({
      grantId: GRANT,
      clientId: CLIENT,
      toolName: 'create_record',
      params: createRecordParams
    })
    if (!proposed.ok) throw new Error('propose failed')

    const lease = testLease(handle.db, proposed.proposal.proposalId, handle.deviceId)
    expect(service.confirm(proposed.proposal.proposalId, lease).kind).toBe('executed')
    expect(service.confirm(proposed.proposal.proposalId, lease).kind).toBe('replayed')
    expect(countOutbox()).toBe(1)
    expect(countRecords()).toBe(1)
  })
})
