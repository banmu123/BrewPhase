import { testLease } from '../helpers/execution-lease'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import { mcpWriteOperations, records as recordsTable } from '../../src/main/database/schema'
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
  createProposal,
  getProposal,
  invalidateProposals
} from '../../src/main/database/repositories/mcp-write-operations'
import { digestParams } from '../../src/main/database/repositories/mcp-idempotency'
import { UNKNOWN_WRITE_POLICY, type RemoteWritePolicyState } from '../../src/shared/contracts/remote-write'

/**
 * P2-B2B-3.2：提案失效与写入策略（**服务层**，真实 SQLite）。
 *
 * 这一组回答的是「谁能让一条待确认提案彻底不可执行」：
 * - 全局失效（Cloud 关闭写入 / 设备撤销 / 换账号）；
 * - 按 Grant 失效（Grant 撤销）；
 * - 确认当刻的策略三态（允许 / 明确关闭 / 无法确认）。
 *
 * 每组断言都同时核对 **operation 状态** 与 **业务表真实行数**——只查错误
 * 字符串会把「拒绝了但已经写进去」这种最坏情况漏掉。
 */

const GRANT_A = 'grt_a'
const GRANT_B = 'grt_b'
const CLIENT = 'chatgpt'
const CREATE_PARAMS = {
  carrier: 'text' as const,
  title: '远程创建',
  note: 'hello',
  idempotency_key: 'k-inv-1'
}

let dir: string
let handle: DatabaseHandle
let services: ToolServices
let events: ApplicationEvents
let policy: RemoteWritePolicyState
let service: RemoteWriteService
let invalidated: { proposalIds: string[]; reason: string }[]

function recordRows(): number {
  return handle.db.select().from(recordsTable).all().length
}

function operation(proposalId: string) {
  return getProposal(handle.db, proposalId)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brewphase-invalidation-'))
  handle = openDatabase(join(dir, 'test.db'))
  events = new ApplicationEvents()
  services = {
    records: new RecordService(handle.db, handle.deviceId, events, () => undefined),
    coffee: new CoffeeService(handle.db),
    canvas: new CanvasService(handle.db, handle.deviceId, events),
    workContexts: new WorkContextService(handle.db, events),
    personalDirection: new PersonalDirectionService(handle.db, events),
    agentJourneys: new AgentJourneyService(handle.db, events)
  }
  policy = { known: true, enabled: true, epoch: 100, source: 'cloud' }
  invalidated = []
  service = new RemoteWriteService(handle.db, handle.deviceId, events, services, {
    now: () => Date.now(),
    grantGuard: () => ({ ok: true as const }),
    writePolicy: () => ({ ...policy }),
    onInvalidated: (event) => invalidated.push(event)
  })
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

function propose(grantId = GRANT_A, key = 'k-inv-1'): string {
  const result = service.propose({
    grantId,
    clientId: CLIENT,
    toolName: 'create_record',
    params: { ...CREATE_PARAMS, idempotency_key: key }
  })
  if (!result.ok) throw new Error(`propose failed: ${result.code}`)
  return result.proposal.proposalId
}

/** 直接落一条指定状态的提案（用于模拟「已批准 / 已成功」这类持久状态）。 */
function seedOperation(
  proposalId: string,
  grantId: string,
  status: 'pending_approval' | 'approved' | 'succeeded' | 'executing' | 'outcome_unknown'
): void {
  createProposal(handle.db, {
    proposalId,
    grantId,
    clientId: CLIENT,
    toolName: 'create_record',
    paramsDigest: digestParams({ carrier: 'text', title: 'x' }),
    status
  })
}

describe('全局失效', () => {
  it('pending_approval → expired，原因落库，业务表零行，且 payload 被清掉', () => {
    const proposalId = propose()
    expect(operation(proposalId)?.status).toBe('pending_approval')

    const released = service.invalidateAll('remote_write_disabled')

    expect(released).toEqual([proposalId])
    const row = operation(proposalId)
    expect(row?.status).toBe('expired')
    expect(row?.invalidationReason).toBe('remote_write_disabled')
    expect(row?.expiresAt).toBeNull()
    expect(recordRows()).toBe(0)
    expect(invalidated).toEqual([{ proposalIds: [proposalId], reason: 'remote_write_disabled' }])

    // 正文已被清掉：再点确认必须是终态拒绝，而不是"再试一次就能写"。
    const decision = service.confirm(proposalId, testLease(handle.db, proposalId, handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('EXPIRED')
    expect(recordRows()).toBe(0)
  })

  it('approved（已确认未执行）同样被失效；确认不会执行', () => {
    seedOperation('op-approved', GRANT_A, 'approved')

    expect(service.invalidateAll('device_revoked')).toEqual(['op-approved'])
    expect(operation('op-approved')?.status).toBe('expired')
    expect(operation('op-approved')?.invalidationReason).toBe('device_revoked')

    const decision = service.confirm('op-approved', testLease(handle.db, 'op-approved', handle.deviceId))
    expect(decision.kind).toBe('refused')
    expect(recordRows()).toBe(0)
  })

  it('succeeded / outcome_unknown / 持久 executing 一行都不动', () => {
    seedOperation('op-succeeded', GRANT_A, 'succeeded')
    seedOperation('op-unknown', GRANT_A, 'outcome_unknown')
    seedOperation('op-executing', GRANT_A, 'executing')

    expect(service.invalidateAll('remote_write_disabled')).toEqual([])
    expect(operation('op-succeeded')?.status).toBe('succeeded')
    expect(operation('op-unknown')?.status).toBe('outcome_unknown')
    expect(operation('op-executing')?.status).toBe('executing')
    // 没有任何行被改 → 不该推空事件给渲染层。
    expect(invalidated).toEqual([])
  })

  it('重复失效事件幂等：第二次 changes = 0，不重复通知', () => {
    const proposalId = propose()
    expect(service.invalidateAll('remote_write_disabled')).toEqual([proposalId])
    expect(service.invalidateAll('remote_write_disabled')).toEqual([])
    expect(invalidated).toHaveLength(1)
  })
})

describe('按 Grant 失效', () => {
  it('只失效目标 Grant，其他 Grant 的提案保持 pending', () => {
    const a = propose(GRANT_A, 'k-a')
    const b = propose(GRANT_B, 'k-b')

    expect(service.invalidateGrant(GRANT_A, 'grant_revoked')).toEqual([a])
    expect(operation(a)?.status).toBe('expired')
    expect(operation(a)?.invalidationReason).toBe('grant_revoked')
    expect(operation(b)?.status).toBe('pending_approval')
    expect(invalidated).toEqual([{ proposalIds: [a], reason: 'grant_revoked' }])
  })
})

describe('确认当刻的写入策略', () => {
  it('策略未知（断线 / 从未同步）→ AUTHORIZATION_UNAVAILABLE，提案仍 pending、零写入', () => {
    const proposalId = propose()
    policy = { ...UNKNOWN_WRITE_POLICY }

    const decision = service.confirm(proposalId, testLease(handle.db, proposalId, handle.deviceId))

    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('AUTHORIZATION_UNAVAILABLE')
    // 不改状态：可能只是瞬时断线，重连 + TTL 内仍可确认。
    expect(operation(proposalId)?.status).toBe('pending_approval')
    expect(recordRows()).toBe(0)
  })

  it('策略明确关闭 → REMOTE_WRITE_DISABLED，提案被失效、零写入', () => {
    const proposalId = propose()
    policy = { known: true, enabled: false, epoch: 101, source: 'cloud' }

    const decision = service.confirm(proposalId, testLease(handle.db, proposalId, handle.deviceId))

    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('REMOTE_WRITE_DISABLED')
    expect(operation(proposalId)?.status).toBe('expired')
    expect(operation(proposalId)?.invalidationReason).toBe('remote_write_disabled')
    expect(recordRows()).toBe(0)
  })

  it('策略允许 → 正常执行，业务表 1 行（证明上面的拒绝不是因为整条链路坏了）', () => {
    const proposalId = propose()
    const decision = service.confirm(proposalId, testLease(handle.db, proposalId, handle.deviceId))
    expect(decision.kind).toBe('executed')
    expect(operation(proposalId)?.status).toBe('succeeded')
    expect(recordRows()).toBe(1)
  })
})

describe('Local 写不受影响', () => {
  it('失效全部 Remote 提案后，本地直接创建的记录仍在', () => {
    const local = {
      records: new RecordService(handle.db, handle.deviceId, events, () => undefined)
    }
    local.records.createFromDraft({
      carrier: 'text',
      title: '本地记录',
      note: 'local',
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
    expect(recordRows()).toBe(1)

    seedOperation('op-pending', GRANT_A, 'pending_approval')
    service.invalidateAll('remote_write_disabled')

    expect(recordRows()).toBe(1)
    expect(
      handle.db.select().from(recordsTable).where(eq(recordsTable.title, '本地记录')).all()
    ).toHaveLength(1)
  })
})

describe('仓储层直接覆盖', () => {
  it('按 grant 过滤的批量失效不会碰到别的 grant', () => {
    seedOperation('op-a', GRANT_A, 'pending_approval')
    seedOperation('op-b', GRANT_B, 'approved')

    const result = invalidateProposals(handle.db, { grantId: GRANT_A, reason: 'grant_revoked' })
    expect(result.changed).toBe(1)
    expect(result.proposalIds).toEqual(['op-a'])
    expect(
      handle.db
        .select()
        .from(mcpWriteOperations)
        .where(eq(mcpWriteOperations.proposalId, 'op-b'))
        .get()?.status
    ).toBe('approved')
  })
})
