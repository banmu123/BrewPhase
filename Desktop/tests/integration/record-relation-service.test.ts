import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RecordDraft } from '@shared/contracts'
import { openDatabase, type Db, type DatabaseHandle } from '../../src/main/database/client'
import * as recordsRepo from '../../src/main/database/repositories/records'
import {
  RecordRelationService,
  RecordRelationServiceError,
  agentRelationActor,
  transitionProposedRelation,
  userRelationActor,
  type RecordRelationServiceErrorCode,
  type ReviewRelationResult
} from '../../src/main/application/record-relations/record-relation-service'

/**
 * Knowledge Network P1：Relation Service 与审核状态机。
 *
 * 真实 SQLite、真实仓储、真实 Service——不 mock 数据库，也不绕过 Service
 * 直接写状态（唯一例外是验证原子守卫的 `transitionProposedRelation`）。
 * 覆盖规格里的 SV-01~12、REV-01~17、QUERY-01~12。
 */

const T0 = 1_700_000_000_000
const T1 = T0 + 60_000
const T2 = T0 + 120_000

let dir = ''
let handle: DatabaseHandle
let db: Db
let service: RecordRelationService
let recordA = ''
let recordB = ''

const user = userRelationActor()
const agent = agentRelationActor('client-abc')

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brewphase-relation-service-test-'))
  handle = openDatabase(join(dir, 'test.db'))
  db = handle.db
  service = new RecordRelationService(db)
  recordA = makeRecord('record A')
  recordB = makeRecord('record B')
})

afterEach(() => {
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

function makeRecord(title: string): string {
  const draft: RecordDraft = {
    carrier: 'text',
    title,
    note: '',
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
  }
  return recordsRepo.createRecord(db, handle.deviceId, draft).id
}

function input(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source_record_id: recordA,
    target_record_id: recordB,
    relationship_type: 'produces',
    reason: 'A produces B',
    ...overrides
  }
}

function expectServiceError(
  code: RecordRelationServiceErrorCode,
  run: () => unknown
): void {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(RecordRelationServiceError)
    expect((error as RecordRelationServiceError).code).toBe(code)
    return
  }
  throw new Error(`expected ${code}`)
}

async function expectServiceErrorAsync(
  code: RecordRelationServiceErrorCode[],
  run: () => Promise<unknown>
): Promise<void> {
  try {
    await run()
  } catch (error) {
    expect(error).toBeInstanceOf(RecordRelationServiceError)
    expect(code).toContain((error as RecordRelationServiceError).code)
    return
  }
  throw new Error(`expected one of ${code.join(' / ')}`)
}

function countRelations(): number {
  const row = handle.sqlite.prepare('select count(*) as n from record_relations').get() as {
    n: number
  }
  return row.n
}

// ================================================================
// Service：提议
// ================================================================

describe('Relation Service 提议（SV）', () => {
  it('SV-01 Agent 提议合法关系，得到 proposed', () => {
    const { relation, created } = service.proposeRelation(agent, input(), T0)

    expect(created).toBe(true)
    expect(relation.status).toBe('proposed')
    expect(relation.source).toBe('agent')
    expect(relation.created_by_client_id).toBe('client-abc')
    expect(relation.reviewed_at).toBeNull()
    expect(relation.created_at).toBe(T0)
    expect(relation.updated_at).toBe(T0)
  })

  it('SV-02 用户来源创建合法关系，得到 proposed', () => {
    const { relation, created } = service.proposeRelation(user, input(), T0)

    expect(created).toBe(true)
    expect(relation.status).toBe('proposed')
    expect(relation.source).toBe('user')
    expect(relation.created_by_client_id).toBeNull()
    expect(relation.reviewed_at).toBeNull()
  })

  it('SV-03 Agent 不能伪造 source=user', () => {
    // 输入里带 source 直接拒绝（strict schema），不会被悄悄忽略。
    expectServiceError('VALIDATION_ERROR', () =>
      service.proposeRelation(agent, input({ source: 'user' }), T0)
    )
    // 伪造 actor 对象（没有可信令牌）同样过不了身份校验。
    expectServiceError('REVIEW_FORBIDDEN', () =>
      service.proposeRelation({ kind: 'user', clientId: null } as never, input(), T0)
    )
    expect(countRelations()).toBe(0)
  })

  it('SV-04 普通创建不能传入 confirmed', () => {
    expectServiceError('VALIDATION_ERROR', () =>
      service.proposeRelation(agent, input({ status: 'confirmed' }), T0)
    )
    expect(countRelations()).toBe(0)
  })

  it('SV-05 普通创建不能传入 rejected', () => {
    expectServiceError('VALIDATION_ERROR', () =>
      service.proposeRelation(user, input({ status: 'rejected' }), T0)
    )
    expect(countRelations()).toBe(0)
  })

  it('SV-06 普通创建不能传入 reviewed_at', () => {
    expectServiceError('VALIDATION_ERROR', () =>
      service.proposeRelation(agent, input({ reviewed_at: T1 }), T0)
    )
    expect(countRelations()).toBe(0)
  })

  it('SV-07 重复提议返回原关系', () => {
    const first = service.proposeRelation(agent, input(), T0)
    const again = service.proposeRelation(agent, input(), T1)

    expect(again.created).toBe(false)
    expect(again.relation.id).toBe(first.relation.id)
    expect(again.relation.created_at).toBe(T0)
    expect(countRelations()).toBe(1)
  })

  it('SV-08 重复提议不覆盖原 reason 和 evidence', () => {
    const first = service.proposeRelation(
      agent,
      input({ reason: '第一次的理由', evidence: [{ record_id: recordA, field: 'note' }] }),
      T0
    )
    const again = service.proposeRelation(
      agent,
      input({ reason: '第二次的理由', evidence: [{ record_id: recordB, field: 'title' }] }),
      T1
    )

    expect(again.relation.id).toBe(first.relation.id)
    expect(again.relation.reason).toBe('第一次的理由')
    expect(again.relation.evidence).toEqual([{ record_id: recordA, field: 'note' }])
    expect(again.relation.updated_at).toBe(T0)
  })

  it('SV-09 已确认关系重复提议不降级', () => {
    const proposed = service.proposeRelation(agent, input(), T0)
    const confirmed = service.reviewRelation(user, {
      relation_id: proposed.relation.id,
      decision: 'confirm'
    }, T1)

    const again = service.proposeRelation(agent, input({ reason: '重新提议' }), T2)
    expect(again.created).toBe(false)
    expect(again.relation.status).toBe('confirmed')
    expect(again.relation.reason).toBe(proposed.relation.reason)
    expect(again.relation.reviewed_at).toBe(confirmed.relation.reviewed_at)
    expect(again.relation.updated_at).toBe(T1)
  })

  it('SV-10 已拒绝关系重复提议不重置', () => {
    const proposed = service.proposeRelation(agent, input(), T0)
    service.reviewRelation(user, { relation_id: proposed.relation.id, decision: 'reject' }, T1)

    const again = service.proposeRelation(agent, input({ reason: '重新提议' }), T2)
    expect(again.created).toBe(false)
    expect(again.relation.status).toBe('rejected')
    expect(again.relation.reviewed_at).toBe(T1)
  })

  it('SV-11 非法 Record 被拒绝', () => {
    expectServiceError('NOT_FOUND', () =>
      service.proposeRelation(agent, input({ target_record_id: crypto.randomUUID() }), T0)
    )
    expect(countRelations()).toBe(0)
  })

  it('SV-12 非法关系类型被拒绝', () => {
    expectServiceError('VALIDATION_ERROR', () =>
      service.proposeRelation(agent, input({ relationship_type: 'depends_on' }), T0)
    )
    expect(countRelations()).toBe(0)
  })

  it('证据只能引用关系两端', () => {
    const third = makeRecord('record C')
    expectServiceError('VALIDATION_ERROR', () =>
      service.proposeRelation(
        agent,
        input({ evidence: [{ record_id: third, excerpt: 'not an endpoint' }] }),
        T0
      )
    )
    expect(countRelations()).toBe(0)
  })

  it('自关联被拒绝', () => {
    expectServiceError('VALIDATION_ERROR', () =>
      service.proposeRelation(agent, input({ target_record_id: recordA }), T0)
    )
    expect(countRelations()).toBe(0)
  })
})

// ================================================================
// Service：审核状态机
// ================================================================

describe('Relation Service 审核状态机（REV）', () => {
  function proposed(type: 'produces' | 'related_to' = 'produces'): string {
    return service.proposeRelation(agent, input({ relationship_type: type }), T0).relation.id
  }

  it('REV-01 proposed 可以被确认', () => {
    const id = proposed()
    const { relation, alreadyReviewed } = service.reviewRelation(
      user,
      { relation_id: id, decision: 'confirm' },
      T1
    )

    expect(alreadyReviewed).toBe(false)
    expect(relation.status).toBe('confirmed')
    expect(relation.reviewed_at).toBe(T1)
  })

  it('REV-02 proposed 可以被拒绝', () => {
    const id = proposed()
    const { relation } = service.reviewRelation(
      user,
      { relation_id: id, decision: 'reject' },
      T1
    )

    expect(relation.status).toBe('rejected')
  })

  it('REV-03 确认后 reviewed_at 不为空', () => {
    const id = proposed()
    const { relation } = service.reviewRelation(user, { relation_id: id, decision: 'confirm' }, T1)
    expect(relation.reviewed_at).toBe(T1)
  })

  it('REV-04 拒绝后 reviewed_at 不为空', () => {
    const id = proposed()
    const { relation } = service.reviewRelation(user, { relation_id: id, decision: 'reject' }, T1)
    expect(relation.reviewed_at).toBe(T1)
  })

  it('REV-05 审核时 updated_at 更新', () => {
    const id = proposed()
    const { relation } = service.reviewRelation(user, { relation_id: id, decision: 'confirm' }, T1)
    expect(relation.updated_at).toBe(T1)
    expect(relation.updated_at).toBeGreaterThan(T0)
  })

  it('REV-06 审核不改变 created_at', () => {
    const id = proposed()
    const { relation } = service.reviewRelation(user, { relation_id: id, decision: 'confirm' }, T1)
    expect(relation.created_at).toBe(T0)
  })

  it('REV-07 confirmed 不能再次拒绝', () => {
    const id = proposed()
    service.reviewRelation(user, { relation_id: id, decision: 'confirm' }, T1)
    expectServiceError('INVALID_STATE_TRANSITION', () =>
      service.reviewRelation(user, { relation_id: id, decision: 'reject' }, T2)
    )
  })

  it('REV-08 rejected 不能再次确认', () => {
    const id = proposed()
    service.reviewRelation(user, { relation_id: id, decision: 'reject' }, T1)
    expectServiceError('INVALID_STATE_TRANSITION', () =>
      service.reviewRelation(user, { relation_id: id, decision: 'confirm' }, T2)
    )
  })

  it('REV-09 confirmed 不能回到 proposed', () => {
    const id = proposed()
    service.reviewRelation(user, { relation_id: id, decision: 'confirm' }, T1)

    // 状态机没有「回到 proposed」的决策；传别的决策直接是校验错误。
    expectServiceError('VALIDATION_ERROR', () =>
      service.reviewRelation(user, { relation_id: id, decision: 'propose' } as never, T2)
    )
    const stored = service.getRelation(id)!
    expect(stored.status).toBe('confirmed')
    expect(stored.reviewed_at).toBe(T1)
  })

  it('REV-10 rejected 不能回到 proposed', () => {
    const id = proposed()
    service.reviewRelation(user, { relation_id: id, decision: 'reject' }, T1)

    expectServiceError('VALIDATION_ERROR', () =>
      service.reviewRelation(user, { relation_id: id, decision: 'propose' } as never, T2)
    )
    expect(service.getRelation(id)!.status).toBe('rejected')
  })

  it('REV-11 重复 confirm 是幂等结果，不重复更新时间', () => {
    const id = proposed()
    const first = service.reviewRelation(user, { relation_id: id, decision: 'confirm' }, T1)
    const again = service.reviewRelation(user, { relation_id: id, decision: 'confirm' }, T2)

    expect(again.alreadyReviewed).toBe(true)
    expect(again.relation.reviewed_at).toBe(first.relation.reviewed_at)
    expect(again.relation.updated_at).toBe(first.relation.updated_at)
    expect(again.relation.updated_at).toBe(T1)
  })

  it('REV-12 重复 reject 是幂等结果，不重复更新时间', () => {
    const id = proposed()
    const first = service.reviewRelation(user, { relation_id: id, decision: 'reject' }, T1)
    const again = service.reviewRelation(user, { relation_id: id, decision: 'reject' }, T2)

    expect(again.alreadyReviewed).toBe(true)
    expect(again.relation.reviewed_at).toBe(first.relation.reviewed_at)
    expect(again.relation.updated_at).toBe(T1)
  })

  it('REV-13 先 confirm 再 reject 必须冲突', () => {
    const id = proposed()
    service.reviewRelation(user, { relation_id: id, decision: 'confirm' }, T1)

    expectServiceError('INVALID_STATE_TRANSITION', () =>
      service.reviewRelation(user, { relation_id: id, decision: 'reject' }, T2)
    )
    const stored = service.getRelation(id)!
    expect(stored.status).toBe('confirmed')
    expect(stored.reviewed_at).toBe(T1)
  })

  it('REV-14 先 reject 再 confirm 必须冲突', () => {
    const id = proposed()
    service.reviewRelation(user, { relation_id: id, decision: 'reject' }, T1)

    expectServiceError('INVALID_STATE_TRANSITION', () =>
      service.reviewRelation(user, { relation_id: id, decision: 'confirm' }, T2)
    )
    expect(service.getRelation(id)!.status).toBe('rejected')
  })

  it('REV-15 无权限调用者不能审核', () => {
    const id = proposed()

    // Agent 只能提议，不能审核。
    expectServiceError('REVIEW_FORBIDDEN', () =>
      service.reviewRelation(agent, { relation_id: id, decision: 'confirm' }, T1)
    )
    // 伪造用户身份（无令牌）同样被拒。
    expectServiceError('REVIEW_FORBIDDEN', () =>
      service.reviewRelation({ kind: 'user', clientId: null } as never, {
        relation_id: id,
        decision: 'confirm'
      }, T1)
    )
    expect(service.getRelation(id)!.status).toBe('proposed')
  })

  it('REV-16 不存在的关系返回 NOT_FOUND', () => {
    expectServiceError('NOT_FOUND', () =>
      service.reviewRelation(user, { relation_id: crypto.randomUUID(), decision: 'confirm' }, T1)
    )
  })

  it('REV-17 并发 confirm / reject 只能有一个成功', async () => {
    const id = proposed()

    const results = await Promise.allSettled([
      Promise.resolve().then(() =>
        service.reviewRelation(user, { relation_id: id, decision: 'confirm' }, T1)
      ),
      Promise.resolve().then(() =>
        service.reviewRelation(user, { relation_id: id, decision: 'reject' }, T1)
      )
    ])

    const fulfilled = results.filter(
      (item): item is PromiseFulfilledResult<ReviewRelationResult> => item.status === 'fulfilled'
    )
    expect(fulfilled).toHaveLength(1)
    expect(['confirmed', 'rejected']).toContain(fulfilled[0].value.relation.status)

    await expectServiceErrorAsync(['INVALID_STATE_TRANSITION', 'CONCURRENT_REVIEW_CONFLICT'], () =>
      Promise.resolve().then(() =>
        service.reviewRelation(
          user,
          {
            relation_id: id,
            decision: fulfilled[0].value.relation.status === 'confirmed' ? 'reject' : 'confirm'
          },
          T1
        )
      )
    )

    // 最终状态与唯一成功的那次一致，没有被第二个请求覆盖。
    expect(service.getRelation(id)!.status).toBe(fulfilled[0].value.relation.status)
  })

  it('原子守卫：非 proposed 的行不会被条件更新命中', () => {
    const id = proposed()
    expect(transitionProposedRelation(db, id, 'confirmed', T1)).toBe(true)
    // 已是终态：影响行数 0，不覆盖 reviewed_at。
    expect(transitionProposedRelation(db, id, 'rejected', T2)).toBe(false)
    const stored = service.getRelation(id)!
    expect(stored.status).toBe('confirmed')
    expect(stored.reviewed_at).toBe(T1)
  })
})

// ================================================================
// Service：查询
// ================================================================

describe('Relation Service 查询（QUERY）', () => {
  it('QUERY-01 查询 proposed', () => {
    const a = service.proposeRelation(agent, input(), T0).relation
    const b = service.proposeRelation(agent, input({ relationship_type: 'supports' }), T0).relation
    service.reviewRelation(user, { relation_id: b.id, decision: 'confirm' }, T1)

    const pending = service.listPendingRelations()
    expect(pending.map((item) => item.id)).toEqual([a.id])
  })

  it('QUERY-02 查询 confirmed', () => {
    const { relation } = service.proposeRelation(agent, input(), T0)
    service.reviewRelation(user, { relation_id: relation.id, decision: 'confirm' }, T1)

    const confirmed = service.listRelationsForRecord(recordA, { status: 'confirmed' })
    expect(confirmed.map((item) => item.id)).toEqual([relation.id])
  })

  it('QUERY-03 查询 rejected', () => {
    const { relation } = service.proposeRelation(agent, input(), T0)
    service.reviewRelation(user, { relation_id: relation.id, decision: 'reject' }, T1)

    const rejected = service.listRelationsForRecord(recordA, { status: 'rejected' })
    expect(rejected.map((item) => item.id)).toEqual([relation.id])
    expect(service.listPendingRelations()).toHaveLength(0)
  })

  it('QUERY-04 查询单个 Record 的全部关系（默认 both）', () => {
    service.proposeRelation(agent, input(), T0)
    service.proposeRelation(agent, input({ relationship_type: 'supports' }), T0)

    expect(service.listRelationsForRecord(recordA)).toHaveLength(2)
    expect(service.listRelationsForRecord(recordB)).toHaveLength(2)
  })

  it('QUERY-05 有向关系 incoming 正确', () => {
    service.proposeRelation(agent, input(), T0)

    expect(service.listRelationsForRecord(recordB, { direction: 'incoming' })).toHaveLength(1)
    expect(service.listRelationsForRecord(recordA, { direction: 'incoming' })).toHaveLength(0)
  })

  it('QUERY-06 有向关系 outgoing 正确', () => {
    service.proposeRelation(agent, input(), T0)

    expect(service.listRelationsForRecord(recordA, { direction: 'outgoing' })).toHaveLength(1)
    expect(service.listRelationsForRecord(recordB, { direction: 'outgoing' })).toHaveLength(0)
  })

  it('QUERY-07 对称关系 incoming 两端都可见', () => {
    const { relation } = service.proposeRelation(
      agent,
      input({ relationship_type: 'related_to' }),
      T0
    )

    for (const recordID of [recordA, recordB]) {
      const rows = service.listRelationsForRecord(recordID, { direction: 'incoming' })
      expect(rows.map((item) => item.id)).toEqual([relation.id])
    }
  })

  it('QUERY-08 对称关系 outgoing 两端都可见', () => {
    const { relation } = service.proposeRelation(
      agent,
      input({ relationship_type: 'related_to' }),
      T0
    )

    for (const recordID of [recordA, recordB]) {
      const rows = service.listRelationsForRecord(recordID, { direction: 'outgoing' })
      expect(rows.map((item) => item.id)).toEqual([relation.id])
    }
  })

  it('QUERY-09 对称关系 both 不重复', () => {
    const { relation } = service.proposeRelation(
      agent,
      input({ relationship_type: 'contradicts' }),
      T0
    )

    for (const recordID of [recordA, recordB]) {
      const rows = service.listRelationsForRecord(recordID, { direction: 'both' })
      expect(rows.map((item) => item.id)).toEqual([relation.id])
    }
  })

  it('QUERY-10 关系类型筛选正确', () => {
    service.proposeRelation(agent, input(), T0)
    service.proposeRelation(agent, input({ relationship_type: 'supports' }), T0)

    const supports = service.listRelationsForRecord(recordA, { relationshipType: 'supports' })
    expect(supports).toHaveLength(1)
    expect(supports[0].relationship_type).toBe('supports')
  })

  it('QUERY-11 分页正确且不重复', () => {
    for (const type of ['produces', 'supports', 'validates'] as const) {
      service.proposeRelation(agent, input({ relationship_type: type }), T0)
    }

    const firstPage = service.listRelationsForRecord(recordA, { limit: 2, offset: 0 })
    const secondPage = service.listRelationsForRecord(recordA, { limit: 2, offset: 2 })

    expect(firstPage).toHaveLength(2)
    expect(secondPage).toHaveLength(1)
    const ids = new Set([...firstPage, ...secondPage].map((item) => item.id))
    expect(ids.size).toBe(3)
  })

  it('QUERY-12 数量上限沿用 200', () => {
    service.proposeRelation(agent, input(), T0)

    expect(service.listRelationsForRecord(recordA, { limit: 200 })).toHaveLength(1)
    expectServiceError('VALIDATION_ERROR', () =>
      service.listRelationsForRecord(recordA, { limit: 201 })
    )
    expectServiceError('VALIDATION_ERROR', () => service.listPendingRelations({ limit: 201 }))
  })

  it('非法关系 ID 查询是校验错误，不存在的关系返回 null', () => {
    expectServiceError('VALIDATION_ERROR', () => service.getRelation('not-a-uuid'))
    expect(service.getRelation(crypto.randomUUID())).toBeNull()
  })
})
