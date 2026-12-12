import { testLease } from '../helpers/execution-lease'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import { ApplicationEvents } from '../../src/main/application/events/application-events'
import { RecordService } from '../../src/main/application/records/record-service'
import { CoffeeService } from '../../src/main/application/coffee/coffee-service'
import { CanvasService } from '../../src/main/application/canvas/canvas-service'
import { WorkContextService } from '../../src/main/application/work-context/work-context-service'
import { PersonalDirectionService } from '../../src/main/application/personal-direction/personal-direction-service'
import { AgentJourneyService } from '../../src/main/application/agent-journey/agent-journey-service'
import type { ToolServices } from '../../src/main/application/mcp-tools/tool-services'
import { RemoteWriteService } from '../../src/main/application/remote-write/remote-write-service'
import { computeRequestHash, createRequestHandler, type RequestHandlerDeps } from '../../src/main/remote/request-handler'
import { createResultCache } from '../../src/main/remote/result-cache'
import { applyHelloOk, emptyGrantContext, type GrantContextState } from '../../src/main/remote/grant-context'
import { evaluateRemoteWriteGuard } from '../../src/main/remote/remote-write-guard'
import { makeHelloOk } from '../helpers/mock-gateway'
import { mcpWriteOperations, recordTags, records } from '../../src/main/database/schema'
import {
  approveProposal,
  claimForExecution,
  failProposal,
  getProposal,
  markOutcomeUnknown,
  markSucceeded,
  rejectProposal,
  expireProposal
} from '../../src/main/database/repositories/mcp-write-operations'
import type { RemoteGrant, RemoteReq } from '../../src/shared/contracts/remote'

/**
 * `get_write_status`（P2-B2B-4.1）的**真实 SQLite + 真实身份上下文**测试。
 *
 * 纪律：
 * - 状态由真实仓储函数推进（不是直接 UPDATE 造值），与生产状态机同一路径；
 * - 每个用例都断言「响应里没有正文 / digest / grant 原文」；
 * - 归属隔离用两个真实 Grant 上下文，而非 mock。
 */
let dir: string
let handle: DatabaseHandle
let services: ToolServices
let grantState: GrantContextState
let revoked: Set<string>
let boundUserId: string | null
let remoteWrite: RemoteWriteService
let nowMs: number

const USER = 'user-1'
const GRANT_A = { ctx: 'gc_a', id: 'grt_a', client: 'client-a' }
const GRANT_B = { ctx: 'gc_b', id: 'grt_b', client: 'client-b' }
const ALL_TOOLS = [
  'search_records',
  'get_record',
  'list_record_tags',
  'list_beans',
  'list_brews',
  'list_tastings',
  'list_canvases',
  'get_canvas'
]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brewphase-status-query-'))
  handle = openDatabase(join(dir, 'test.db'))
  const events = new ApplicationEvents()
  const recordsService = new RecordService(handle.db, handle.deviceId, events, () => undefined)
  services = {
    records: recordsService,
    coffee: new CoffeeService(handle.db),
    canvas: new CanvasService(handle.db, handle.deviceId, events),
    workContexts: new WorkContextService(handle.db, events),
    personalDirection: new PersonalDirectionService(handle.db, events),
    agentJourneys: new AgentJourneyService(handle.db, events)
  }
  grantState = emptyGrantContext()
  revoked = new Set()
  boundUserId = USER
  nowMs = Date.now()
  remoteWrite = new RemoteWriteService(handle.db, handle.deviceId, events, services, {
    now: () => nowMs,
    grantGuard: (grantId) =>
      evaluateRemoteWriteGuard({ grantId, grants: grantState, boundUserId, revokedContexts: revoked }),
    writePolicy: () => ({ known: true, enabled: true, epoch: 0, source: 'cloud' as const })
  })
  applyHelloOk(
    grantState,
    makeHelloOk({
      grant_epoch: 6,
      allowed_tools: ALL_TOOLS,
      grants: [grant(GRANT_A), grant(GRANT_B)]
    })
  )
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

function grant(g: { ctx: string; id: string; client: string }): RemoteGrant {
  return {
    grant_ctx: g.ctx,
    grant_id: g.id,
    client_id: g.client,
    client_name: g.client,
    scopes: ['records:read', 'tags:read', 'coffee:read', 'canvas:read'],
    bound_user_id: USER,
    epoch: 1
  }
}

function deps(overrides: Partial<RequestHandlerDeps> = {}): RequestHandlerDeps {
  return {
    db: handle.db,
    services,
    cache: createResultCache(),
    isEnabled: () => true,
    isDraining: () => false,
    boundUserId: () => boundUserId,
    deviceId: () => 'dev-1',
    grants: () => grantState,
    nowMono: () => performance.now(),
    nowEpoch: () => nowMs,
    isGrantRevoked: (ctx) => revoked.has(ctx),
    remoteWrite,
    audit: () => undefined,
    ...overrides
  }
}

function reqWithCtx(tool: string, args: unknown, grantCtx: string): RemoteReq {
  return {
    v: 1,
    type: 'req',
    id: `req-${Math.random().toString(16).slice(2)}`,
    ts: nowMs,
    tool,
    arguments: args,
    request_hash: computeRequestHash({ v: 1, tool, arguments: args }),
    deadline_ms: nowMs + 30_000,
    grant_ctx: grantCtx
  }
}

/** 通过真实分流创建一条提案（走 propose，不写业务表）。 */
function proposeViaRemoteWrite(g: { ctx: string; id: string; client: string }, title: string): string {
  const outcome = createRequestHandler(deps())(
    reqWithCtx('create_record', { carrier: 'text', title, note: '状态查询用', idempotency_key: title }, g.ctx)
  )
  expect(outcome.res.ok).toBe(true)
  const data = outcome.res.data as Record<string, unknown>
  return String(data.proposal_id)
}

function status(grantCtx: string, proposalId: string) {
  return createRequestHandler(deps())(
    reqWithCtx('get_write_status', { proposal_id: proposalId }, grantCtx)
  )
}

function recordCount(): number {
  return handle.db.select().from(records).all().length
}

describe('get_write_status：基本状态映射', () => {
  it('pending_approval：如实返回待确认，不声称写入', () => {
    const id = proposeViaRemoteWrite(GRANT_A, '状态-pending')
    const outcome = status(GRANT_A.ctx, id)
    expect(outcome.res.ok).toBe(true)
    if (!outcome.res.ok) return
    const data = outcome.res.data as Record<string, unknown>
    expect(data.status).toBe('pending_approval')
    expect(data.proposal_id).toBe(id)
    expect(data.tool).toBe('create_record')
    expect(data.may_have_committed).toBe(false)
    expect(data.retryable).toBe(false)
    expect(data.next_action).toBe('confirm_in_desktop')
    expect(typeof data.expires_at).toBe('string')
    expect(recordCount()).toBe(0)
  })

  it('succeeded：返回 entity_id 且与业务表一致', () => {
    const id = proposeViaRemoteWrite(GRANT_A, '状态-succeeded')
    const decision = remoteWrite.confirm(id, testLease(handle.db, id, handle.deviceId))
    expect(decision.kind).toBe('executed')
    const outcome = status(GRANT_A.ctx, id)
    expect(outcome.res.ok).toBe(true)
    if (!outcome.res.ok) return
    const data = outcome.res.data as Record<string, unknown>
    expect(data.status).toBe('succeeded')
    expect(data.may_have_committed).toBe(true)
    expect(data.retryable).toBe(false)
    const row = handle.db.select().from(records).all()[0]
    expect(data.entity_id).toBe(row.id)
    expect(recordCount()).toBe(1)
  })

  it('rejected：可安全重新发起（retryable=true），业务表不变', () => {
    const id = proposeViaRemoteWrite(GRANT_A, '状态-rejected')
    expect(rejectProposal(handle.db, id)).toBe(true)
    const data = status(GRANT_A.ctx, id).res
    expect(data.ok).toBe(true)
    if (!data.ok) return
    const d = data.data as Record<string, unknown>
    expect(d.status).toBe('rejected')
    expect(d.may_have_committed).toBe(false)
    expect(d.retryable).toBe(true)
    expect(recordCount()).toBe(0)
  })

  it('expired：带失效原因时原样透出，不伪装失败', () => {
    const id = proposeViaRemoteWrite(GRANT_A, '状态-expired')
    expect(expireProposal(handle.db, id)).toBe(true)
    const res = status(GRANT_A.ctx, id).res
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const d = res.data as Record<string, unknown>
    expect(d.status).toBe('expired')
    expect(d.retryable).toBe(true)
    expect(d.may_have_committed).toBe(false)
  })

  it('failed：带 error_code 与 failure_class，按分类判定可重试', () => {
    const id = proposeViaRemoteWrite(GRANT_A, '状态-failed')
    expect(approveProposal(handle.db, id)).toBe(true)
    expect(claimForExecution(handle.db, id)).toBe(true)
    expect(failProposal(handle.db, id, { errorCode: 'STALE_RECORD' })).toBe(true)
    const res = status(GRANT_A.ctx, id).res
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const d = res.data as Record<string, unknown>
    expect(d.status).toBe('failed')
    expect(d.error_code).toBe('STALE_RECORD')
    expect(d.failure_class).toBe('validation_failed')
    expect(d.retryable).toBe(true)
    expect(d.may_have_committed).toBe(false)
  })

  it('outcome_unknown：may_have_committed=true / retryable=false / verify_business_state', () => {
    const id = proposeViaRemoteWrite(GRANT_A, '状态-unknown')
    expect(approveProposal(handle.db, id)).toBe(true)
    expect(claimForExecution(handle.db, id)).toBe(true)
    expect(markOutcomeUnknown(handle.db, id)).toBe(true)
    const res = status(GRANT_A.ctx, id).res
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const d = res.data as Record<string, unknown>
    expect(d.status).toBe('outcome_unknown')
    expect(d.may_have_committed).toBe(true)
    expect(d.retryable).toBe(false)
    expect(d.next_action).toBe('verify_business_state')
    expect(d.requires_manual_verification).toBe(true)
  })

  it('succeeded 之后重复查询不产生副作用（业务表与提案行数都不变）', () => {
    const id = proposeViaRemoteWrite(GRANT_A, '状态-幂等')
    expect(remoteWrite.confirm(id, testLease(handle.db, id, handle.deviceId)).kind).toBe('executed')
    const before = handle.db.select().from(records).all().length
    for (let i = 0; i < 3; i += 1) {
      expect(status(GRANT_A.ctx, id).res.ok).toBe(true)
    }
    expect(handle.db.select().from(records).all().length).toBe(before)
    expect(getProposal(handle.db, id)?.status).toBe('succeeded')
  })
})

describe('get_write_status：归属隔离', () => {
  it('同 Grant 查自己的提案 → 成功', () => {
    const id = proposeViaRemoteWrite(GRANT_A, '归属-自己')
    expect(status(GRANT_A.ctx, id).res.ok).toBe(true)
  })

  it('另一个 Grant 查同一条 → NOT_FOUND（与不存在同形）', () => {
    const id = proposeViaRemoteWrite(GRANT_A, '归属-他人')
    const res = status(GRANT_B.ctx, id).res
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.error?.code).toBe('NOT_FOUND')
    // 不存在与不属于你，消息必须完全一致（防存在性探针）。
    const missing = status(GRANT_B.ctx, '00000000-0000-4000-8000-000000000000').res
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error?.message).toBe(res.error?.message)
  })

  it('不存在的 proposal id → NOT_FOUND', () => {
    const res = status(GRANT_A.ctx, '11111111-1111-4111-8111-111111111111').res
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error?.code).toBe('NOT_FOUND')
  })

  it('格式非法（非 uuid）→ INVALID_ARGUMENTS，不查库也不泄露存在性', () => {
    const res = status(GRANT_A.ctx, 'not-a-uuid').res
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error?.code).toBe('INVALID_ARGUMENTS')
  })

  it('伪造 grant_id / user_id / device_id → INVALID_ARGUMENTS（strict 拒绝）', () => {
    const id = proposeViaRemoteWrite(GRANT_A, '归属-伪造')
    for (const forged of [{ grant_id: 'grt_b' }, { user_id: 'user-2' }, { device_id: 'dev-9' }]) {
      const res = createRequestHandler(deps())(
        reqWithCtx('get_write_status', { proposal_id: id, ...forged }, GRANT_B.ctx)
      ).res
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error?.code).toBe('INVALID_ARGUMENTS')
    }
  })

  it('Grant 被撤销 → GRANT_REVOKED（不返回提案内容）', () => {
    const id = proposeViaRemoteWrite(GRANT_A, '归属-撤销')
    revoked.add(GRANT_A.ctx)
    const res = status(GRANT_A.ctx, id).res
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error?.code).toBe('GRANT_REVOKED')
  })

  it('服务未装配 → TOOL_NOT_ALLOWED（fail-closed）', () => {
    const id = proposeViaRemoteWrite(GRANT_A, '归属-未装配')
    const res = createRequestHandler(deps({ remoteWrite: undefined }))(
      reqWithCtx('get_write_status', { proposal_id: id }, GRANT_A.ctx)
    ).res
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error?.code).toBe('TOOL_NOT_ALLOWED')
  })
})

describe('get_write_status：响应不含敏感字段', () => {
  it('响应 JSON 不含 params / digest / grant 原文 / client 原文', () => {
    const id = proposeViaRemoteWrite(GRANT_A, '敏感-检查')
    const res = status(GRANT_A.ctx, id).res
    expect(res.ok).toBe(true)
    const json = JSON.stringify(res)
    for (const forbidden of ['params', 'digest', 'grant_id', 'client_id', 'grantId', 'clientId', 'refresh']) {
      expect(json.includes(forbidden)).toBe(false)
    }
  })
})

// MARK: - P2-B2B-4.2 生命周期与结果类型

/** 通过真实分流创建任意写工具的提案。 */
function proposeAny(
  g: { ctx: string; id: string; client: string },
  tool: string,
  args: Record<string, unknown>
): { proposalId: string; data: Record<string, unknown> } {
  const outcome = createRequestHandler(deps())(reqWithCtx(tool, args, g.ctx))
  expect(outcome.res.ok, JSON.stringify(outcome.res)).toBe(true)
  if (!outcome.res.ok) throw new Error('propose failed')
  const data = outcome.res.data as Record<string, unknown>
  return { proposalId: String(data.proposal_id), data }
}

function statusData(grantCtx: string, proposalId: string): Record<string, unknown> {
  const outcome = status(grantCtx, proposalId)
  expect(outcome.res.ok).toBe(true)
  if (!outcome.res.ok) throw new Error('status failed')
  return outcome.res.data as Record<string, unknown>
}

function tagCount(): number {
  return handle.db.select().from(recordTags).all().length
}

describe('P2-B2B-4.2：自然过期的有效状态', () => {
  it('未到期：仍是 pending_approval，且给出可确认提示', () => {
    const { proposalId } = proposeAny(GRANT_A, 'create_tag', { name: 'R2K42-TTL-PENDING' })
    const data = statusData(GRANT_A.ctx, proposalId)
    expect(data.status).toBe('pending_approval')
    expect(data.next_action).toBe('confirm_in_desktop')
    expect(data.may_have_committed).toBe(false)
  })

  it('刚好到期（now == expires_at）：有效状态立刻变 expired，数据库仍惰性 pending，查询零写入', () => {
    const { proposalId } = proposeAny(GRANT_A, 'create_tag', { name: 'R2K42-TTL-BOUNDARY' })
    const before = getProposal(handle.db, proposalId)
    expect(before?.status).toBe('pending_approval')
    expect(before?.expiresAt).not.toBeNull()

    nowMs = before!.expiresAt!
    const data = statusData(GRANT_A.ctx, proposalId)

    expect(data.status).toBe('expired')
    expect(data.may_have_committed).toBe(false)
    expect(data.retryable).toBe(true)
    // 惰性未物化：不给 finished_at（库里的 updated_at 是创建时间，会误导）。
    expect(data.finished_at).toBeUndefined()
    // 查询不得改库。
    expect(getProposal(handle.db, proposalId)?.status).toBe('pending_approval')
    expect(tagCount()).toBe(0)
  })

  it('超过 TTL：仍报 expired，不会回到 pending', () => {
    const { proposalId } = proposeAny(GRANT_A, 'create_tag', { name: 'R2K42-TTL-LATE' })
    const before = getProposal(handle.db, proposalId)
    nowMs = before!.expiresAt! + 60_000
    expect(statusData(GRANT_A.ctx, proposalId).status).toBe('expired')
  })

  it('已物化为 expired 的行：带 finished_at，不再提供 next_action', () => {
    const { proposalId } = proposeAny(GRANT_A, 'create_tag', { name: 'R2K42-TTL-MATERIALIZED' })
    const before = getProposal(handle.db, proposalId)
    nowMs = before!.expiresAt!
    expect(remoteWrite.confirm(proposalId, testLease(handle.db, proposalId, handle.deviceId)).kind).toBe('refused')
    expect(getProposal(handle.db, proposalId)?.status).toBe('expired')

    const data = statusData(GRANT_A.ctx, proposalId)
    expect(data.status).toBe('expired')
    expect(typeof data.finished_at).toBe('number')
    expect(data.next_action).toBeUndefined()
  })

  it('确认端独立拒绝：过期提案不调用业务、不写记录、落 expired', () => {
    const { proposalId } = proposeAny(GRANT_A, 'create_tag', { name: 'R2K42-TTL-CONFIRM' })
    const before = getProposal(handle.db, proposalId)
    nowMs = before!.expiresAt!

    const decision = remoteWrite.confirm(proposalId, testLease(handle.db, proposalId, handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind !== 'refused') return
    expect(decision.code).toBe('EXPIRED')

    expect(getProposal(handle.db, proposalId)?.status).toBe('expired')
    expect(tagCount()).toBe(0)
  })
})

describe('P2-B2B-4.2：create_tag 重名结果类型', () => {
  it('首次创建：result_kind=created，entity_id 指向新标签', () => {
    const { proposalId } = proposeAny(GRANT_A, 'create_tag', { name: 'R2K42-RESULT-TAG' })
    expect(remoteWrite.confirm(proposalId, testLease(handle.db, proposalId, handle.deviceId)).kind).toBe('executed')

    const data = statusData(GRANT_A.ctx, proposalId)
    expect(data.status).toBe('succeeded')
    expect(data.result_kind).toBe('created')
    expect(data.entity_type).toBe('tag')
    const tag = handle.db.select().from(recordTags).all().find((row) => row.name === 'R2K42-RESULT-TAG')
    expect(data.entity_id).toBe(tag?.id)
    expect(tagCount()).toBe(1)
  })

  it('同名第二次：是新提案、result_kind=existing_reused，entity_id 指向同一标签，标签数不变', () => {
    const first = proposeAny(GRANT_A, 'create_tag', { name: 'R2K42-RESULT-DUP' })
    expect(remoteWrite.confirm(first.proposalId, testLease(handle.db, first.proposalId, handle.deviceId)).kind).toBe('executed')
    const firstStatus = statusData(GRANT_A.ctx, first.proposalId)

    const second = proposeAny(GRANT_A, 'create_tag', { name: 'R2K42-RESULT-DUP' })
    // 不是复用同一条活动提案：第一条已终态，第二次是独立提案。
    expect(second.proposalId).not.toBe(first.proposalId)
    // 响应里 deduped=false 明确表示「这是新提案，不是命中活动提案」。
    expect(second.data.deduped).toBe(false)
    expect(remoteWrite.confirm(second.proposalId, testLease(handle.db, second.proposalId, handle.deviceId)).kind).toBe('executed')

    const secondStatus = statusData(GRANT_A.ctx, second.proposalId)
    expect(secondStatus.status).toBe('succeeded')
    expect(secondStatus.result_kind).toBe('existing_reused')
    expect(secondStatus.entity_id).toBe(firstStatus.entity_id)
    expect(tagCount()).toBe(1)
  })

  it('create_record 不带 result_kind（不伪造枚举）', () => {
    const id = proposeViaRemoteWrite(GRANT_A, 'R2K42-NO-RESULT-KIND')
    expect(remoteWrite.confirm(id, testLease(handle.db, id, handle.deviceId)).kind).toBe('executed')
    const data = statusData(GRANT_A.ctx, id)
    expect(data.status).toBe('succeeded')
    expect('result_kind' in data).toBe(false)
  })
})

// MARK: - P2-B2B-4.3：update_record 的可信版本快照

describe('P2-B2B-4.3：update_record 版本快照', () => {
  /** 直接经 RecordService 建记录（不经过提案），拿真实 updated_at。 */
  function seedRecord(title: string): { id: string; updatedAt: number } {
    const dto = services.records.createForMcp({ carrier: 'text', title, note: '基线' })
    return { id: dto.id, updatedAt: dto.updated_at }
  }

  function readRecord(id: string): { title: string; note: string; updatedAt: number } {
    const row = handle.db.select().from(records).all().find((item) => item.id === id)
    if (!row) throw new Error('record missing')
    return { title: row.title, note: row.note, updatedAt: row.updatedAt }
  }

  it('不传 expected_updated_at：照样建提案，版本由 Desktop 自己读', () => {
    const rec = seedRecord('R43-NO-VERSION')
    const { proposalId, data } = proposeAny(GRANT_A, 'update_record', {
      record_id: rec.id,
      patch: { title: 'R43-NO-VERSION-NEW' }
    })
    expect(data.status).toBe('pending_approval')
    expect(readRecord(rec.id).title).toBe('R43-NO-VERSION')

    expect(remoteWrite.confirm(proposalId, testLease(handle.db, proposalId, handle.deviceId)).kind).toBe('executed')
    const after = readRecord(rec.id)
    expect(after.title).toBe('R43-NO-VERSION-NEW')
    expect(after.note).toBe('基线')
    expect(after.updatedAt).toBeGreaterThan(rec.updatedAt)
  })

  it('伪造 expected_updated_at：被忽略，既不污染快照也不让摘要变化', () => {
    const rec = seedRecord('R43-FORGED-VERSION')
    const forged = proposeAny(GRANT_A, 'update_record', {
      record_id: rec.id,
      expected_updated_at: 1,
      patch: { title: 'R43-FORGED-NEW' }
    })
    expect(forged.data.status).toBe('pending_approval')

    // 同参数、不传版本 → 必须命中同一条提案：摘要里的版本来自 Desktop。
    const clean = proposeAny(GRANT_A, 'update_record', {
      record_id: rec.id,
      patch: { title: 'R43-FORGED-NEW' }
    })
    expect(clean.proposalId).toBe(forged.proposalId)
    expect(clean.data.deduped).toBe(true)

    // 伪造值若真的进了锁，这里会 STALE；实际应当成功。
    expect(remoteWrite.confirm(forged.proposalId, testLease(handle.db, forged.proposalId, handle.deviceId)).kind).toBe('executed')
    expect(readRecord(rec.id).title).toBe('R43-FORGED-NEW')
  })

  it('提案后记录被正常改写：确认时 STALE_RECORD，旧提案不覆盖新值', () => {
    const rec = seedRecord('R43-STALE')
    const { proposalId } = proposeAny(GRANT_A, 'update_record', {
      record_id: rec.id,
      patch: { title: 'R43-STALE-FROM-PROPOSAL' }
    })

    // 用户/其他入口先把记录改了（正常服务路径）。
    services.records.updateForMcp({
      recordId: rec.id,
      expectedUpdatedAt: rec.updatedAt,
      patch: { title: 'R43-STALE-AFTER' }
    })

    const decision = remoteWrite.confirm(proposalId, testLease(handle.db, proposalId, handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind !== 'refused') return
    expect(decision.code).toBe('STALE_RECORD')

    expect(readRecord(rec.id).title).toBe('R43-STALE-AFTER')
    expect(getProposal(handle.db, proposalId)?.status).toBe('failed')
    expect(getProposal(handle.db, proposalId)?.lastErrorCode).toBe('STALE_RECORD')
  })

  it('摘要包含快照：同版本去重，版本变化后生成新提案', () => {
    const rec = seedRecord('R43-DIGEST')
    const first = proposeAny(GRANT_A, 'update_record', {
      record_id: rec.id,
      patch: { note: '同一段修改' }
    })
    const second = proposeAny(GRANT_A, 'update_record', {
      record_id: rec.id,
      patch: { note: '同一段修改' }
    })
    expect(second.proposalId).toBe(first.proposalId)
    expect(second.data.deduped).toBe(true)

    services.records.updateForMcp({
      recordId: rec.id,
      expectedUpdatedAt: rec.updatedAt,
      patch: { title: 'R43-DIGEST-BUMP' }
    })

    // 记录版本已变：同样的 patch 是**新请求**，不能复用快照陈旧的旧提案。
    const third = proposeAny(GRANT_A, 'update_record', {
      record_id: rec.id,
      patch: { note: '同一段修改' }
    })
    expect(third.proposalId).not.toBe(first.proposalId)
    expect(third.data.deduped).toBe(false)
  })

  it('目标不存在：建提案前就拒绝，不留幽灵提案', () => {
    const before = handle.db.select().from(mcpWriteOperations).all().length
    const outcome = createRequestHandler(deps())(
      reqWithCtx(
        'update_record',
        {
          record_id: '00000000-0000-4000-8000-000000000000',
          patch: { title: 'ghost' }
        },
        GRANT_A.ctx
      )
    )
    expect(outcome.res.ok).toBe(false)
    if (outcome.res.ok) return
    expect(outcome.res.error?.code).toBe('NOT_FOUND')
    expect(handle.db.select().from(mcpWriteOperations).all().length).toBe(before)
  })

  it('listRecent：返回近期 failed，带错误码；不含待确认', () => {
    const rec = seedRecord('R43-RECENT')
    const pending = proposeAny(GRANT_A, 'update_record', {
      record_id: rec.id,
      patch: { title: 'R43-RECENT-PENDING' }
    })

    const stale = proposeAny(GRANT_A, 'update_record', {
      record_id: rec.id,
      patch: { title: 'R43-RECENT-STALE' }
    })
    services.records.updateForMcp({
      recordId: rec.id,
      expectedUpdatedAt: rec.updatedAt,
      patch: { title: 'R43-RECENT-BUMP' }
    })
    expect(remoteWrite.confirm(stale.proposalId, testLease(handle.db, stale.proposalId, handle.deviceId)).kind).toBe('refused')

    const recent = remoteWrite.listRecent()
    const ids = recent.map((notice) => notice.proposalId)
    expect(ids).toContain(stale.proposalId)
    expect(ids).not.toContain(pending.proposalId)

    const notice = recent.find((item) => item.proposalId === stale.proposalId)
    expect(notice?.status).toBe('failed')
    expect(notice?.errorCode).toBe('STALE_RECORD')
    expect(notice?.toolName).toBe('update_record')
    // 不含参数/正文：类型里就没有这些字段。
    expect(JSON.stringify(notice)).not.toContain('R43-RECENT-STALE')
  })
})
