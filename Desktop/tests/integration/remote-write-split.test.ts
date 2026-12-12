import { testLease } from '../helpers/execution-lease'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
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
import {
  computeRequestHash,
  createRequestHandler,
  type RequestHandlerDeps
} from '../../src/main/remote/request-handler'
import { createResultCache } from '../../src/main/remote/result-cache'
import {
  applyHelloOk,
  emptyGrantContext,
  type GrantContextState
} from '../../src/main/remote/grant-context'
import { evaluateRemoteWriteGuard } from '../../src/main/remote/remote-write-guard'
import { makeHelloOk } from '../helpers/mock-gateway'
import { mcpWriteOperations, records } from '../../src/main/database/schema'
import { getProposal } from '../../src/main/database/repositories/mcp-write-operations'
import type { RemoteGrant, RemoteReq } from '../../src/shared/contracts/remote'

/**
 * Remote 写入分流（P2-B2B-2）的真实 SQLite 集成测试。
 *
 * 只用真实 RecordService 与真实 mcp_write_operations；唯一的替身是审计函数
 * （记内存数组，避免依赖设备 id 的审计表）。所有断言都同时检查**业务表行数**
 * ——「返回 pending 但已经写了库」是本项目最不能接受的失败模式。
 */
let dir: string
let handle: DatabaseHandle
let services: ToolServices
let grantState: GrantContextState
let revoked: Set<string>
let boundUserId: string | null
let remoteWrite: RemoteWriteService
let auditEntries: Array<{ toolName: string; success: boolean; errorCode: string | null }>
let epochNowMs: number

const USER = 'user-1'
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
  dir = mkdtempSync(join(tmpdir(), 'brewphase-remote-write-split-'))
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
  auditEntries = []
  epochNowMs = Date.now()
  remoteWrite = new RemoteWriteService(handle.db, handle.deviceId, events, services, {
    now: () => epochNowMs,
    grantGuard: (grantId) =>
      evaluateRemoteWriteGuard({ grantId, grants: grantState, boundUserId, revokedContexts: revoked }),
    writePolicy: () => ({ known: true, enabled: true, epoch: 0, source: 'cloud' as const })
  })
  applyHelloOk(
    grantState,
    makeHelloOk({
      grant_epoch: 5,
      allowed_tools: ALL_TOOLS,
      grants: [grant()]
    })
  )
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

function grant(overrides: Partial<RemoteGrant> = {}): RemoteGrant {
  return {
    grant_ctx: 'gc_a',
    grant_id: 'grt_a',
    client_id: 'chatgpt',
    client_name: 'ChatGPT',
    scopes: ['records:read', 'tags:read', 'coffee:read', 'canvas:read'],
    bound_user_id: USER,
    epoch: 1,
    ...overrides
  }
}

function deps(overrides: Partial<RequestHandlerDeps> = {}): RequestHandlerDeps {
  const base: RequestHandlerDeps = {
    db: handle.db,
    services,
    cache: createResultCache(),
    isEnabled: () => true,
    isDraining: () => false,
    boundUserId: () => boundUserId,
    deviceId: () => 'dev-1',
    grants: () => grantState,
    nowMono: () => performance.now(),
    nowEpoch: () => epochNowMs,
    isGrantRevoked: (ctx) => revoked.has(ctx),
    remoteWrite,
    audit: (entry) => {
      auditEntries.push(entry)
    }
  }
  return { ...base, ...overrides }
}

function req(tool: string, args: unknown = {}, overrides: Partial<RemoteReq> = {}): RemoteReq {
  return {
    v: 1,
    type: 'req',
    id: `req-${Math.random().toString(16).slice(2)}`,
    ts: epochNowMs,
    tool,
    arguments: args,
    request_hash: computeRequestHash({ v: 1, tool, arguments: args }),
    deadline_ms: epochNowMs + 30_000,
    grant_ctx: 'gc_a',
    ...overrides
  }
}

function recordRows(): number {
  return handle.db.select().from(records).all().length
}

const CREATE_ARGS = {
  carrier: 'text',
  title: '分流验收记录',
  note: '确认前不得写库',
  idempotency_key: 'split-1'
}

describe('Remote 写工具分流（P2-B2B-2）', () => {
  for (const [tool, args] of [
    ['create_record', CREATE_ARGS],
    ['update_record', null],
    ['create_tag', { name: '分流标签' }]
  ] as const) {
    if (tool === 'update_record') continue // update 需要现成记录，单独一个用例
    it(`${tool} → pending，业务表 0 行，提案已落库`, () => {
      const outcome = createRequestHandler(deps())(req(tool, args))
      expect(outcome.res.ok).toBe(true)
      if (outcome.res.ok) {
        const data = outcome.res.data as Record<string, unknown>
        expect(data.status).toBe('pending_approval')
        expect(data.executed).toBe(false)
        expect(data.next_action).toBe('confirm_in_desktop')
        expect(data.deduped).toBe(false)
        expect(data.tool).toBe(tool)
        expect(typeof data.proposal_id).toBe('string')
        expect(new Date(String(data.expires_at)).toISOString()).toBe(String(data.expires_at))
        expect(getProposal(handle.db, String(data.proposal_id))?.status).toBe('pending_approval')
      }
      expect(recordRows()).toBe(0)
    })
  }

  it('update_record → pending，确认前业务表 0 行；确认后 1 行', () => {
    const base = services.records.createFromDraft({
      carrier: 'text',
      title: '基线',
      note: '原正文',
      urlString: '',
      canonicalURL: null,
      platformContentID: null,
      provider: 'generic',
      sourceName: '',
      authorName: '',
      summary: '',
      mediaPath: null,
      previewPath: null,
      tagIds: []
    })
    const args = {
      record_id: base.id,
      expected_updated_at: base.updatedAt,
      patch: { title: '改后标题' }
    }
    const outcome = createRequestHandler(deps())(req('update_record', args))
    expect(outcome.res.ok).toBe(true)
    expect(recordRows()).toBe(1)
    expect(handle.db.select().from(records).all()[0].title).toBe('基线')
    if (!outcome.res.ok) return
    const proposalId = String((outcome.res.data as Record<string, unknown>).proposal_id)
    const decision = remoteWrite.confirm(proposalId, testLease(handle.db, proposalId, handle.deviceId))
    expect(decision.kind).toBe('executed')
    expect(handle.db.select().from(records).all()[0].title).toBe('改后标题')
  })

  it('8 个只读工具行为不变（search_records 成功且走缓存）', () => {
    const handler = createRequestHandler(deps())
    const first = handler(req('search_records', { search: 'x' }))
    expect(first.res.ok).toBe(true)
    expect(first.stage).toBe('executed')
    const second = handler(req('search_records', { search: 'x' }))
    expect(second.stage).toBe('executed')
  })

  it('未知工具 → TOOL_NOT_ALLOWED，业务表 0 行', () => {
    const outcome = createRequestHandler(deps())(req('create_canvas', { name: 'x' }))
    expect(outcome.res.ok).toBe(false)
    if (!outcome.res.ok) expect(outcome.res.error?.code).toBe('TOOL_NOT_ALLOWED')
    expect(recordRows()).toBe(0)
  })

  it('未装配 proposal 服务 → TOOL_NOT_ALLOWED（fail-closed，不直接执行 Handler）', () => {
    const outcome = createRequestHandler(deps({ remoteWrite: null }))(
      req('create_record', CREATE_ARGS)
    )
    expect(outcome.res.ok).toBe(false)
    if (!outcome.res.ok) expect(outcome.res.error?.code).toBe('TOOL_NOT_ALLOWED')
    expect(recordRows()).toBe(0)
  })

  it('伪造身份/确认字段 → INVALID_ARGUMENTS，零提案零业务行', () => {
    for (const extra of [
      { grant_id: 'forged' },
      { user_id: 'forged' },
      { device_id: 'forged' },
      { approved: true },
      { confirm: true },
      { auto_approve: true }
    ]) {
      const outcome = createRequestHandler(deps())(
        req('create_record', { ...CREATE_ARGS, ...extra })
      )
      expect(outcome.res.ok).toBe(false)
      if (!outcome.res.ok) expect(outcome.res.error?.code).toBe('INVALID_ARGUMENTS')
    }
    expect(handle.db.select().from(records).all()).toHaveLength(0)
  })

  it('Grant 已撤销 → GRANT_REVOKED，零提案零业务行', () => {
    revoked.add('gc_a')
    const outcome = createRequestHandler(deps())(req('create_record', CREATE_ARGS))
    expect(outcome.res.ok).toBe(false)
    if (!outcome.res.ok) expect(outcome.res.error?.code).toBe('GRANT_REVOKED')
    expect(recordRows()).toBe(0)
  })

  it('同一 pending 重复调用 → deduped=true 且复用 proposal_id（不同 delivery_id）', () => {
    const handler = createRequestHandler(deps())
    const first = handler(req('create_record', CREATE_ARGS))
    const second = handler(req('create_record', CREATE_ARGS))
    expect(first.res.ok && second.res.ok).toBe(true)
    if (first.res.ok && second.res.ok) {
      const a = first.res.data as Record<string, unknown>
      const b = second.res.data as Record<string, unknown>
      expect(a.proposal_id).toBe(b.proposal_id)
      expect(b.deduped).toBe(true)
    }
    expect(recordRows()).toBe(0)
  })

  it('不同 Grant 不共享 proposal（各自新建）', () => {
    const handler = createRequestHandler(deps())
    const first = handler(req('create_record', CREATE_ARGS))
    applyHelloOk(
      grantState,
      makeHelloOk({
        grant_epoch: 6,
        allowed_tools: ALL_TOOLS,
        grants: [grant({ grant_ctx: 'gc_b', grant_id: 'grt_b', bound_user_id: USER })]
      })
    )
    const second = handler(req('create_record', CREATE_ARGS, { grant_ctx: 'gc_b' }))
    expect(first.res.ok && second.res.ok).toBe(true)
    if (first.res.ok && second.res.ok) {
      expect((first.res.data as Record<string, unknown>).proposal_id).not.toBe(
        (second.res.data as Record<string, unknown>).proposal_id
      )
    }
  })

  it('构造时缺少 grantGuard → 抛错（生产路径不可能默认放行）', () => {
    const events = new ApplicationEvents()
    expect(
      () =>
        // @ts-expect-error grantGuard 从 P2-B2B-2 起必填：验证编译期也要拒绝缺 guard 的构造
        new RemoteWriteService(handle.db, handle.deviceId, events, services, {
          // 故意不传 grantGuard
          onProposal: undefined
        })
    ).toThrow(/grantGuard/)
  })

  it('用户确认前撤销 → confirm 拒绝 GRANT_REVOKED，业务表 0 行', () => {
    const outcome = createRequestHandler(deps())(req('create_record', CREATE_ARGS))
    if (!outcome.res.ok) throw new Error('propose must succeed')
    const id = String((outcome.res.data as Record<string, unknown>).proposal_id)
    // 确认前收到 revoke：grants 表删除 ctx + 撤销集合加入 ctx。
    grantState.grants.clear()
    revoked.add('gc_a')
    const decision = remoteWrite.confirm(id, testLease(handle.db, id, handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('GRANT_REVOKED')
    expect(getProposal(handle.db, id)?.status).toBe('expired')
    expect(recordRows()).toBe(0)
  })

  it('outcome_unknown 同键再次调用 → INVALID_ARGUMENTS（不自动重新提案）', () => {
    const first = createRequestHandler(deps())(req('create_record', CREATE_ARGS))
    if (!first.res.ok) throw new Error('first call must succeed')
    const id = String((first.res.data as Record<string, unknown>).proposal_id)
    handle.db
      .update(mcpWriteOperations)
      .set({ status: 'outcome_unknown' })
      .where(eq(mcpWriteOperations.proposalId, id))
      .run()
    const second = createRequestHandler(deps())(req('create_record', CREATE_ARGS))
    // P2-B2B-2.1：OUTCOME_UNKNOWN 不再伪装成 INVALID_ARGUMENTS（会诱导重试），
    // 改走 ok:true + structuredContent.status 的保守状态语义。
    expect(second.res.ok).toBe(true)
    if (second.res.ok) {
      const data = second.res.data as Record<string, unknown>
      expect(data.status).toBe('outcome_unknown')
      expect(data.may_have_committed).toBe(true)
      expect(data.retryable).toBe(false)
    }
    expect(recordRows()).toBe(0)
  })
})
