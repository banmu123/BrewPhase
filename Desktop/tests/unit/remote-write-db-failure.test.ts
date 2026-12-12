import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import { ApplicationEvents } from '../../src/main/application/events/application-events'
import { RemoteWriteService } from '../../src/main/application/remote-write/remote-write-service'
import { createProposal, getProposal } from '../../src/main/database/repositories/mcp-write-operations'
import { records } from '../../src/main/database/schema'
import type { ToolServices } from '../../src/main/application/mcp-tools/tool-services'

/**
 * P2-B2B-5.1：`get_write_status` 的**数据库读取失败**路径。
 *
 * 4.1 把这条列为缺口（「实现上会冒泡，但没有测试证据」）。这里用**真实
 * SQLite 连接**制造失败：打开、写一条真实提案、然后关掉连接，再调查询。
 * 不 mock repository，也不损坏文件——关连接就是生产里「库不可用」的最小形态。
 *
 * 断言的重点不是错误文案，而是**没有降级**：
 * - 不能返回 `pending`（会让 AI 以为还在等确认）；
 * - 不能返回 `succeeded`（会谎报写入）；
 * - 不能返回 `NOT_FOUND`（会谎报不存在）；
 * - 不能顺手写业务数据。
 */
let dir: string
let handle: DatabaseHandle

const GRANT = 'grt-crash'
const CLIENT = 'client-crash'

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brewphase-db-failure-'))
  handle = openDatabase(join(dir, 'test.db'))
})

afterEach(() => {
  try {
    handle.close()
  } catch {
    // 已经关过了：本文件的用例会主动关连接。
  }
  rmSync(dir, { recursive: true, force: true })
})

function makeService(): RemoteWriteService {
  return new RemoteWriteService(
    handle.db,
    handle.deviceId,
    new ApplicationEvents(),
    // 查询路径不碰工具服务；这里只需要构造参数合法。
    {} as ToolServices,
    {
      grantGuard: () => ({ ok: true as const }),
      writePolicy: () => ({ known: true, enabled: true, epoch: 0, source: 'cloud' as const })
    }
  )
}

function seedProposal(proposalId: string): void {
  createProposal(handle.db, {
    proposalId,
    grantId: GRANT,
    clientId: CLIENT,
    toolName: 'create_record',
    paramsDigest: 'digest-db-failure',
    status: 'pending_approval',
    expiresAt: Date.now() + 60_000
  })
}

describe('get_write_status：数据库不可用', () => {
  it('连接已关闭时抛错，而不是返回 pending / succeeded / NOT_FOUND', () => {
    const proposalId = '11111111-1111-4111-8111-111111111111'
    seedProposal(proposalId)
    const service = makeService()

    handle.close()

    let outcome: unknown = null
    let threw = false
    try {
      outcome = service.getStatus(proposalId, { grantId: GRANT, clientId: CLIENT })
    } catch {
      threw = true
    }

    expect(threw).toBe(true)
    // 即使没抛，也不能是一个「看起来正常」的结论。
    expect(outcome).toBeNull()
  })

  it('连接已关闭时 listRecent 同样抛错，不返回空数组冒充「没有终态」', () => {
    seedProposal('22222222-2222-4222-8222-222222222222')
    const service = makeService()
    handle.close()

    expect(() => service.listRecent()).toThrow()
  })

  it('失败路径不产生任何业务写入', () => {
    const proposalId = '33333333-3333-4333-8333-333333333333'
    seedProposal(proposalId)
    const service = makeService()
    handle.close()

    try {
      service.getStatus(proposalId, { grantId: GRANT, clientId: CLIENT })
    } catch {
      // 预期内
    }

    // 重新打开同一个文件只读取证：业务表仍为空，提案状态未被查询改动。
    const reopened = openDatabase(join(dir, 'test.db'))
    expect(reopened.db.select().from(records).all()).toHaveLength(0)
    expect(getProposal(reopened.db, proposalId)?.status).toBe('pending_approval')
    reopened.close()
  })
})
