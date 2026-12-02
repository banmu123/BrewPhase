import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { Db } from '../../src/main/database/client'
import { migrate } from '../../src/main/database/migrations'
import { schema } from '../../src/main/database/schema'
import {
  createCoffeeLog,
  deleteCoffeeLog,
  updateCoffeeLog
} from '../../src/main/database/repositories/coffee-logs'
import { expectedSignature, sha256 } from '../../src/main/sync/auth'
import { generateIdentity } from '../../src/main/sync/tls-identity'
import { SyncServer } from '../../src/main/sync/server'
import { SYNC_PROTOCOL_VERSION } from '../../src/shared/contracts/version'
import { syncTlsFetch } from '../helpers/sync-tls-fetch'

/**
 * CoffeeLog 出站拉取（Desktop → iOS）的真实 HTTP 集成测试。
 *
 * 用真实 HTTPS + 真实 SQLite + 真实配对握手；验证：
 * 鉴权、只返回 coffeeLog、只返回本机来源、回查当前行、墓碑、分页、幂等、
 * 参数校验、manifest 能力声明。绝不触碰用户真实库。
 */
const LOCAL_DEVICE_ID = '11111111-1111-4111-8111-111111111111'
const REMOTE_DEVICE_ID = '22222222-2222-4222-8222-222222222222'
const DAY = 1_735_689_600_000

let dir: string
let dbPath: string
let db: Database.Database
let server: SyncServer
let certPem = ''
let baseUrl = ''
let token = ''

const tlsFetch = (url: string, init?: RequestInit) => syncTlsFetch(url, init, certPem)

const probePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const net = require('node:net') as typeof import('node:net')
    const socket = net.createServer()
    socket.listen(0, '127.0.0.1', () => {
      const address = socket.address()
      const port = typeof address === 'object' && address ? address.port : 0
      socket.close(() => (port > 0 ? resolve(port) : reject(new Error('no free port'))))
    })
    socket.on('error', reject)
  })

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bp-coffee-pull-'))
  dbPath = join(dir, 'brewphase.db')
  db = new Database(dbPath)
  db.pragma('foreign_keys = ON')
  migrate(db)
  // openDatabase 会生成这个值；测试用裸库，显式写入本机来源 id。
  db.prepare("insert into local_state (key, value) values ('deviceId', ?)").run(LOCAL_DEVICE_ID)
  server = new SyncServer(db, 'bp_desk_pull', 'BrewPhase · 拉取', () => {}, undefined, generateIdentity())
  certPem = server.tlsCertPem()
  const state = await server.start(['127.0.0.1'], await probePort())
  baseUrl = `https://127.0.0.1:${state.port}`
  const { code } = server.pairingPayload()
  const paired = await tlsFetch(`${baseUrl}/api/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pairingCode: code, deviceName: 'iPhone 拉取' })
  })
  expect(paired.status).toBe(200)
  token = ((await paired.json()) as { token: string }).token
})

afterEach(async () => {
  server.stop()
  db.close()
  await rm(dir, { recursive: true, force: true })
})

function bearer(): Record<string, string> {
  return { authorization: `Bearer ${token}` }
}

function signedHeaders(body: Buffer): Record<string, string> {
  const timestamp = String(Date.now())
  const nonce = createHash('sha256').update(`${timestamp}${Math.random()}`).digest('hex').slice(0, 16)
  return {
    authorization: `Bearer ${token}`,
    'x-bp-timestamp': timestamp,
    'x-bp-nonce': nonce,
    'x-bp-signature': expectedSignature(token, timestamp, nonce, sha256(body)),
    'content-type': 'application/json'
  }
}

/** Drizzle 句柄：repository 需要 .transaction()，裸 sqlite 没有。 */
function repoDb(): Db {
  return drizzle(db, { schema }) as Db
}

function seedLocal(name: string): string {
  return createCoffeeLog(repoDb(), LOCAL_DEVICE_ID, { name, tastedAt: DAY }).id
}

function seedRemoteViaApply(entityId: string, name: string): void {
  // 模拟 iOS → Desktop 同步落库：device_id 用远端设备 id，不应出现在出站。
  db.prepare(
    `insert into change_log (entity_type, entity_id, operation, revision, device_id, created_at)
     values ('coffeeLog', ?, 'upsert', 1, ?, ?)`
  ).run(entityId, REMOTE_DEVICE_ID, DAY)
  db.prepare(
    `insert into coffee_logs (id, name, drink_type, place_name, tasted_at, flavor_notes, notes, image_path, created_at, updated_at)
     values (?, ?, '', '', ?, '', '', null, ?, ?)`
  ).run(entityId, name, DAY, DAY, DAY)
}

async function pull(query = ''): Promise<{
  status: number
  body: {
    changes: Array<{
      seq: number
      entityType: string
      entityId: string
      operation: string
      fingerprint: string | null
      payload: Record<string, unknown> | null
    }>
    nextSeq: number
    hasMore: boolean
  }
}> {
  const response = await tlsFetch(`${baseUrl}/api/sync/changes${query}`, { headers: bearer() })
  return { status: response.status, body: (await response.json()) as never }
}

// MARK: - 用例

describe('GET /api/sync/changes', () => {
  it('未配对设备返回 401', async () => {
    const response = await tlsFetch(`${baseUrl}/api/sync/changes`, {
      headers: { authorization: 'Bearer bad-token' }
    })
    expect(response.status).toBe(401)
  })

  it('manifest 声明 coffeeLogPull 能力且主版本仍为 2', async () => {
    const response = await tlsFetch(`${baseUrl}/api/sync/manifest`, { headers: bearer() })
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      protocolVersion: number
      capabilities?: { coffeeLogPull?: boolean }
    }
    expect(body.protocolVersion).toBe(SYNC_PROTOCOL_VERSION)
    expect(body.capabilities?.coffeeLogPull).toBe(true)
  })

  it('只返回本机来源的 coffeeLog，upsert 回查当前行且 imagePath 投影为 null', async () => {
    const id = seedLocal('埃塞俄比亚手冲')
    seedRemoteViaApply('33333333-3333-4333-8333-333333333333', '远端记录不该回推')
    const { status, body } = await pull()
    expect(status).toBe(200)
    expect(body.changes).toHaveLength(1)
    expect(body.changes[0].entityId).toBe(id)
    expect(body.changes[0].operation).toBe('upsert')
    expect(body.changes[0].payload?.name).toBe('埃塞俄比亚手冲')
    expect(body.changes[0].payload?.imagePath).toBeNull()
    expect(body.changes[0].fingerprint).toMatch(/^[a-f0-9]{64}$/)
  })

  it('不返回 Bean / Record / Canvas 等其他实体', async () => {
    seedLocal('一条咖啡')
    db.prepare(
      `insert into change_log (entity_type, entity_id, operation, revision, device_id, created_at)
       values ('canvas', ?, 'create', 1, ?, ?)`
    ).run('44444444-4444-4444-8444-444444444444', LOCAL_DEVICE_ID, DAY)
    db.prepare(
      `insert into change_log (entity_type, entity_id, operation, revision, device_id, created_at)
       values ('record', ?, 'create', 1, ?, ?)`
    ).run('55555555-5555-4555-8555-555555555555', LOCAL_DEVICE_ID, DAY)
    const { body } = await pull()
    expect(body.changes.every((change) => change.entityType === 'coffeeLog')).toBe(true)
  })

  it('delete 事件返回墓碑（payload/fingerprint 为 null）', async () => {
    const id = seedLocal('将被删除')
    deleteCoffeeLog(repoDb(), LOCAL_DEVICE_ID, id)
    const { body } = await pull()
    const change = body.changes.find((item) => item.entityId === id)
    expect(change?.operation).toBe('delete')
    expect(change?.payload).toBeNull()
    expect(change?.fingerprint).toBeNull()
  })

  it('多次更新同页合并为最后一条，不遗漏删除', async () => {
    const id = seedLocal('原名')
    updateCoffeeLog(repoDb(), LOCAL_DEVICE_ID, id, { name: '第一次修改' })
    updateCoffeeLog(repoDb(), LOCAL_DEVICE_ID, id, { name: '第二次修改' })
    const { body } = await pull()
    const items = body.changes.filter((item) => item.entityId === id)
    expect(items).toHaveLength(1)
    expect(items[0].payload?.name).toBe('第二次修改')

    deleteCoffeeLog(repoDb(), LOCAL_DEVICE_ID, id)
    const after = await pull(`?since=${body.nextSeq}`)
    expect(after.body.changes.some((item) => item.entityId === id && item.operation === 'delete')).toBe(true)
  })

  it('分页不漏变更、不跳过 seq，重复拉取幂等', async () => {
    const ids = Array.from({ length: 5 }, (_, index) => seedLocal(`咖啡 ${index}`))
    const first = await pull('?limit=2')
    expect(first.body.changes.length).toBeLessThanOrEqual(2)
    expect(first.body.hasMore).toBe(true)
    const seen: string[] = []
    let cursor = 0
    let hasMore = true
    while (hasMore) {
      const page = await pull(`?since=${cursor}&limit=2`)
      for (const change of page.body.changes) seen.push(change.entityId)
      cursor = page.body.nextSeq
      hasMore = page.body.hasMore
    }
    expect(seen.sort()).toEqual(ids.sort())
    const repeat = await pull(`?since=${cursor}`)
    expect(repeat.body.changes).toHaveLength(0)
  })

  it('change_log.payload 为 null 时仍能构建 upsert 内容', async () => {
    seedLocal('无流水 payload')
    const payloadIsNull = db
      .prepare("select payload from change_log where entity_type = 'coffeeLog'")
      .get() as { payload: string | null }
    expect(payloadIsNull.payload).toBeNull()
    const { body } = await pull()
    expect(body.changes[0].payload?.name).toBe('无流水 payload')
  })

  it('非法 since / limit 参数返回 400', async () => {
    expect((await pull('?since=-1')).status).toBe(400)
    expect((await pull('?since=abc')).status).toBe(400)
    expect((await pull('?limit=0')).status).toBe(400)
    expect((await pull('?limit=9999')).status).toBe(400)
  })
})
