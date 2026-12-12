import { testLease } from '../helpers/execution-lease'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import { ApplicationEvents } from '../../src/main/application/events/application-events'
import { RecordService } from '../../src/main/application/records/record-service'
import type { ToolServices } from '../../src/main/application/mcp-tools/tool-services'
import { RemoteWriteService } from '../../src/main/application/remote-write/remote-write-service'
import { mcpWriteOperations, recordTags, records } from '../../src/main/database/schema'
import {
  createProposal,
  getProposal
} from '../../src/main/database/repositories/mcp-write-operations'
import { computeRequestHash, createRequestHandler } from '../../src/main/remote/request-handler'
import { createResultCache } from '../../src/main/remote/result-cache'
import { applyHelloOk, emptyGrantContext } from '../../src/main/remote/grant-context'
import { makeHelloOk } from '../helpers/mock-gateway'
import type { RemoteGrant, RemoteReq } from '../../src/shared/contracts/remote'

/**
 * 八类重复请求正确性的真实 SQLite 验证（P2-B2B-2.1 §六）。
 * 每条断言都同时核对 SQLite 的 operation 状态与业务表行数/内容。
 */
let dir: string
let handle: DatabaseHandle
let service: RemoteWriteService

const USER = 'user-1'
const GRANT: RemoteGrant = {
  grant_ctx: 'gc_a',
  grant_id: 'grt_a',
  client_id: 'chatgpt',
  client_name: 'ChatGPT',
  scopes: ['records:read', 'tags:read', 'coffee:read', 'canvas:read'],
  bound_user_id: USER,
  epoch: 1
}
const ARGS = { carrier: 'text', title: '重复请求记录', idempotency_key: 'dup-1' }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brewphase-outcome-unknown-'))
  handle = openDatabase(join(dir, 'test.db'))
  const events = new ApplicationEvents()
  const recordsService = new RecordService(handle.db, handle.deviceId, events, () => undefined)
  const services = {
    records: recordsService,
    coffee: null,
    canvas: null,
    workContexts: null,
    personalDirection: null,
    agentJourneys: null
  } as unknown as ToolServices
  service = new RemoteWriteService(handle.db, handle.deviceId, events, services, {
    grantGuard: () => ({ ok: true as const }),
    writePolicy: () => ({ known: true, enabled: true, epoch: 0, source: 'cloud' as const })
  })
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

function handler() {
  const grantState = emptyGrantContext()
  applyHelloOk(
    grantState,
    makeHelloOk({
      grant_epoch: 1,
      allowed_tools: ['search_records'],
      grants: [GRANT]
    })
  )
  return createRequestHandler({
    db: handle.db,
    services: {
      records: new RecordService(handle.db, handle.deviceId, new ApplicationEvents(), () => undefined)
    } as ToolServices,
    cache: createResultCache(),
    isEnabled: () => true,
    isDraining: () => false,
    boundUserId: () => USER,
    deviceId: () => 'dev-1',
    grants: () => grantState,
    nowMono: () => performance.now(),
    nowEpoch: () => Date.now(),
    isGrantRevoked: () => false,
    remoteWrite: service,
    audit: () => undefined
  })
}

function req(overrides: Partial<RemoteReq> = {}): RemoteReq {
  const args = overrides.arguments ?? ARGS
  const tool = overrides.tool ?? 'create_record'
  return {
    v: 1,
    type: 'req',
    id: `req-${Math.random().toString(16).slice(2)}`,
    ts: Date.now(),
    tool,
    arguments: args,
    request_hash: computeRequestHash({ v: 1, tool, arguments: args }),
    deadline_ms: Date.now() + 30_000,
    grant_ctx: 'gc_a',
    ...overrides
  }
}

function setStatus(id: string, status: string): void {
  handle.db
    .update(mcpWriteOperations)
    .set({ status })
    .where(eq(mcpWriteOperations.proposalId, id))
    .run()
}

function rowCount(): number {
  return handle.db.select().from(records).all().length
}

describe('重复请求安全验证（真实 SQLite）', () => {
  it('1. 原 proposal pending：同参再调用 → 复用、不新建、业务零行', () => {
    const first = handler()(req())
    if (!first.res.ok) throw new Error('first propose failed')
    const id = String((first.res.data as Record<string, unknown>).proposal_id)
    const second = handler()(req())
    if (!second.res.ok) throw new Error('second propose failed')
    expect((second.res.data as Record<string, unknown>).deduped).toBe(true)
    expect((second.res.data as Record<string, unknown>).proposal_id).toBe(id)
    expect(handle.db.select().from(mcpWriteOperations).all()).toHaveLength(1)
    expect(rowCount()).toBe(0)
  })

  it('2. 原 proposal approved：同参再调用 → 复用真实 approved 状态，不建第二个执行任务', () => {
    const first = handler()(req())
    if (!first.res.ok) throw new Error('propose failed')
    const id = String((first.res.data as Record<string, unknown>).proposal_id)
    setStatus(id, 'approved')
    const second = handler()(req())
    if (!second.res.ok) throw new Error('second call failed')
    expect((second.res.data as Record<string, unknown>).status).toBe('approved')
    expect((second.res.data as Record<string, unknown>).deduped).toBe(true)
    expect(handle.db.select().from(mcpWriteOperations).all()).toHaveLength(1)
    expect(rowCount()).toBe(0)
  })

  it('3. 原 proposal succeeded：同参再调用 → 新独立提案，原成功保持', () => {
    const first = handler()(req())
    if (!first.res.ok) throw new Error('propose failed')
    const id = String((first.res.data as Record<string, unknown>).proposal_id)
    expect(service.confirm(id, testLease(handle.db, id, handle.deviceId)).kind).toBe('executed')
    const before = rowCount()
    const second = handler()(req())
    if (!second.res.ok) throw new Error('second call failed')
    expect((second.res.data as Record<string, unknown>).deduped).toBe(false)
    expect(getProposal(handle.db, id)?.status).toBe('succeeded')
    expect(rowCount()).toBe(before) // 新提案只是 pending，没有自动写入
  })

  it('4. 原 proposal failed：同参再调用 → 允许新建（失败类别已知未提交），原行保留', () => {
    const first = handler()(req())
    if (!first.res.ok) throw new Error('propose failed')
    const id = String((first.res.data as Record<string, unknown>).proposal_id)
    setStatus(id, 'failed')
    const second = handler()(req())
    if (!second.res.ok) throw new Error('second call failed')
    expect((second.res.data as Record<string, unknown>).deduped).toBe(false)
    expect(getProposal(handle.db, id)?.status).toBe('failed')
    expect(rowCount()).toBe(0)
  })

  it('5. 原 proposal outcome_unknown：同参再调用 → ok:true 状态语义，零新建零写入', () => {
    const first = handler()(req())
    if (!first.res.ok) throw new Error('propose failed')
    const id = String((first.res.data as Record<string, unknown>).proposal_id)
    setStatus(id, 'outcome_unknown')
    const second = handler()(req())
    expect(second.res.ok).toBe(true)
    if (second.res.ok) {
      const data = second.res.data as Record<string, unknown>
      expect(data.status).toBe('outcome_unknown')
      expect(data.may_have_committed).toBe(true)
      expect(data.retryable).toBe(false)
      expect(data.next_action).toBe('verify_business_state')
      expect(data.proposal_id).toBe(id)
      expect('executed' in data).toBe(false)
    }
    expect(handle.db.select().from(mcpWriteOperations).all()).toHaveLength(1)
    expect(getProposal(handle.db, id)?.status).toBe('outcome_unknown')
    expect(rowCount()).toBe(0)
  })

  it('6. 响应丢失后查询：getStatus 读库真实状态（不依赖 UI / 不新建）', () => {
    const first = handler()(req())
    if (!first.res.ok) throw new Error('propose failed')
    const id = String((first.res.data as Record<string, unknown>).proposal_id)
    const status = service.getStatus(id, { grantId: GRANT.grant_id, clientId: GRANT.client_id })
    expect(status).toMatchObject({ ok: true, status: 'pending_approval' })
    expect(handle.db.select().from(mcpWriteOperations).all()).toHaveLength(1)
    expect(rowCount()).toBe(0)
  })

  it('7. 客户端重新发起相同参数（不同 delivery）：pending 复用，业务不重复', () => {
    const a = handler()(req({ id: 'delivery-a' }))
    const b = handler()(req({ id: 'delivery-b' }))
    const c = handler()(req({ id: 'delivery-c' }))
    expect(a.res.ok && b.res.ok && c.res.ok).toBe(true)
    if (a.res.ok && c.res.ok) {
      expect((a.res.data as Record<string, unknown>).proposal_id).toBe(
        (c.res.data as Record<string, unknown>).proposal_id
      )
    }
    expect(handle.db.select().from(mcpWriteOperations).all()).toHaveLength(1)
    expect(rowCount()).toBe(0)
  })

  it('8. outcome_unknown 后重新发起同参：无第二个 proposal，无业务写入，未误报参数错误', () => {
    const first = handler()(req())
    if (!first.res.ok) throw new Error('propose failed')
    setStatus(String((first.res.data as Record<string, unknown>).proposal_id), 'outcome_unknown')
    const second = handler()(req())
    // 关键回归：旧实现会返回 isError + INVALID_ARGUMENTS，诱导 AI 重试。
    expect(second.res.ok).toBe(true)
    expect(second.deliver).toBe(true)
    if (second.res.ok) {
      expect((second.res.data as Record<string, unknown>).status).toBe('outcome_unknown')
    }
    expect(handle.db.select().from(mcpWriteOperations).all()).toHaveLength(1)
    expect(handle.db.select().from(recordTags).all()).toHaveLength(0)
    expect(rowCount()).toBe(0)
  })

  it('真正的 INVALID_ARGUMENTS 仍可被识别，不伪装为 outcome_unknown', () => {
    const outcome = handler()(
      req({ arguments: { carrier: 'video', approved: true } })
    )
    expect(outcome.res.ok).toBe(false)
    if (!outcome.res.ok) {
      expect(outcome.res.error?.code).toBe('INVALID_ARGUMENTS')
      expect(JSON.stringify(outcome.res.error)).not.toContain('outcome_unknown')
    }
    expect(handle.db.select().from(mcpWriteOperations).all()).toHaveLength(0)
    expect(rowCount()).toBe(0)
  })
})
