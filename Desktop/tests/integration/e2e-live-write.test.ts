/**
 * 端到端远程写入验收（临时探针，验收后删除）。
 *
 * ## 它是什么
 *
 * **真 Cloud × 真 Desktop**：Cloud 是真的 Hono 进程（`http://127.0.0.1:3100`，
 * 独立 Postgres），Desktop 是真的 `createRemoteService`（真 better-sqlite3、
 * 真迁移、真 device store、真 Ed25519 握手、真 ws 客户端）。
 *
 * 这是这条链路上第一次两端都是真实现。此前所有测试要么 Cloud 侧用内存 app +
 * 模拟设备（`tests/helpers/forward.ts`），要么 Desktop 侧用 mock 网关
 * （`tests/helpers/mock-gateway.ts`），中间那条真实 WSS 从未串接过。
 *
 * ## 唯一被代劳的两步
 *
 * 1. 设备确认码：真实流程由用户在浏览器输入 6 位码，种子脚本用同一用户 token 代劳；
 * 2. 点「确认」按钮：真实流程是用户在确认卡上点两下，这里直接调
 *    `confirmWriteWithLease()`——那正是确认按钮的处理函数。
 *
 * 其余全部走生产代码：Lease 签发与校验、BEGIN IMMEDIATE 事务、ACK Outbox。
 */
import { existsSync, readFileSync } from 'node:fs'
import { createPrivateKey } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { ApplicationEvents } from '../../src/main/application/events/application-events'
import { RecordService } from '../../src/main/application/records/record-service'
import { RemoteWriteService } from '../../src/main/application/remote-write/remote-write-service'
import type { ToolServices } from '../../src/main/application/mcp-tools/tool-services'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import { createDeviceStore, deviceStorePaths } from '../../src/main/remote/device-identity'
import { createRemoteService, type RemoteService } from '../../src/main/remote/remote-service'
import type { RemoteSecretBox } from '../../src/main/remote/device-identity'
import type { RemoteWriteGuardResult } from '../../src/main/remote/remote-write-guard'
import { testWebSocketFactory } from '../helpers/ws-client'

const SEED_PATH = process.env.E2E_SEED_OUT ?? '/tmp/bp-e2e/seed.json'

/**
 * 没有本地 Cloud 与种子文件时**跳过**，不是失败。
 *
 * 这条用例要连一个真的 Cloud 进程（`http://127.0.0.1:3100`）与一个装了写
 * scope 的 grant，那些不是全量测试能凭空造出来的外部条件。`skipIf` 让
 * `pnpm test` 在普通环境下保持绿，同时把「怎么接真链路」这件事写进代码。
 *
 * 跑法见 `Desktop/docs/REMOTE_MCP_WRITE_LOCAL_E2E_ACCEPTANCE_REPORT.md`。
 */
const HAS_ENV = existsSync(SEED_PATH)

const seed = (HAS_ENV ? JSON.parse(readFileSync(SEED_PATH, 'utf8')) : {}) as {
  base: string
  userId: string
  deviceId: string
  deviceToken: string
  privateKeyPkcs8: string
  grantId: string
  mcpToken: string
}

let dir: string
let handle: DatabaseHandle
let service: RemoteService | null = null

function memoryBox(): RemoteSecretBox {
  return {
    available: () => true,
    async encrypt(plain) {
      return Buffer.from(`ENC:${plain}`, 'utf8')
    },
    async decrypt(payload) {
      const text = payload.toString('utf8')
      if (!text.startsWith('ENC:')) throw new Error('bad ciphertext')
      return text.slice(4)
    }
  }
}

async function mcp(method: string, params: unknown, id = 1): Promise<any> {
  const res = await fetch(`${seed.base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${seed.mcpToken}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  const text = await res.text()
  try {
    return JSON.parse(text)
  } catch {
    const line = text.split('\n').find((l) => l.startsWith('data: '))
    return line ? JSON.parse(line.slice(6)) : { raw: text.slice(0, 400) }
  }
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timeout: ${label}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

describe.skipIf(!HAS_ENV)('真 Cloud × 真 Desktop 写入链路（P2-B2B-5.7+）', () => {
  afterAll(async () => {
    await service?.stop()
    handle?.close()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('设备上线 → MCP 写调用 → 生成提案 → 确认 → 落库 → ACK', async () => {
    dir = mkdtempSync(join(tmpdir(), 'brewphase-live-write-'))
    handle = openDatabase(join(dir, 'live.db'))

    // ---- Desktop 侧装配（全部生产实现）----
    const events = new ApplicationEvents()
    const records = new RecordService(handle.db, handle.deviceId, events, () => undefined)
    const services = {
      records,
      coffee: null,
      canvas: null,
      workContexts: null,
      personalDirection: null,
      agentJourneys: null,
    } as unknown as ToolServices

    const grantGuardRef: { current: ((g: string) => RemoteWriteGuardResult) | null } = { current: null }
    const writePolicyRef: { current: (() => any) | null } = { current: null }

    const writer = new RemoteWriteService(handle.db, handle.deviceId, events, services, {
      grantGuard: (grantId) =>
        grantGuardRef.current?.(grantId) ?? { ok: false as const, reason: 'context_not_ready' as const },
      writePolicy: () => writePolicyRef.current?.() ?? { known: false as const },
      expectedLeaseIssuer: seed.base,
      currentUserId: () => seed.userId,
    })

    // ---- 设备凭据：用种子脚本通过真实路由拿到的 token 与私钥 ----
    const paths = deviceStorePaths(dir)
    const store = createDeviceStore(paths, memoryBox())
    await store.save({
      deviceId: seed.deviceId,
      boundUserId: seed.userId,
      cloudOrigin: seed.base,
      deviceToken: seed.deviceToken,
      privateKey: createPrivateKey(seed.privateKeyPkcs8),
      registeredAt: Date.now(),
      tokenExpiresAt: null,
    })

    service = createRemoteService({
      db: handle.db,
      services,
      remoteWrite: writer,
      grantGuardRef,
      writePolicyRef,
      currentUserId: () => seed.userId,
      baseDir: dir,
      cloudOrigin: seed.base,
      secretBox: memoryBox(),
      webSocketFactory: testWebSocketFactory,
      clientVersion: 'e2e-live',
      log: (line) => {
        if (process.env.E2E_VERBOSE === '1') console.log(line)
      },
    })

    await service.start()
    // 5.5A 门禁在真链路上是硬的：未接受撤销知情时 enable() 会被拒绝，
    // lastError 明确要求先接受。所以顺序必须是「先接受、再开启」。
    const refused = await service.enable()
    expect(refused.enabled).toBe(false)
    expect(refused.lastError).toContain('revocation disclosure')
    console.log('[e2e] enable-before-accept ->', refused.lastError)

    service.acceptWriteContract()
    const afterEnable = await service.enable()
    console.log('[e2e] enable-after-accept -> enabled =', afterEnable.enabled)

    // 真 WSS 握手：Cloud 侧确认设备在线
    try {
      await waitFor(() => service!.status().linkState === 'online', 20_000, 'desktop online')
    } catch (err) {
      const d = service.diagnose()
      console.log('[e2e] diagnose ->', JSON.stringify({ ...d, ackHolds: d.ackHolds }))
      throw err
    }
    const online = service.status()
    expect(online.linkState).toBe('online')
    const grantCount = Array.isArray(online.grants)
      ? online.grants.length
      : Object.keys(online.grants as object).length
    expect(grantCount).toBeGreaterThan(0)
    console.log('[e2e] grants on desktop ->', JSON.stringify(online.grants).slice(0, 300))

    // ---- 写入前：库里没有记录 ----
    const countRecords = () =>
      (handle.sqlite.prepare('select count(*) as n from records').get() as { n: number }).n
    const before = countRecords()
    expect(before).toBe(0)

    // ---- 1. Claude 侧发起写入（真实 MCP HTTP）----
    const call = await mcp('tools/call', {
      name: 'create_record',
      arguments: {
        carrier: 'text',
        title: '来自 Claude 的远程写入',
        note: '这条记录由真 Cloud 经真 WSS 转发到真 Desktop 写入本地 SQLite。',
        idempotency_key: 'e2e-live-write-1',
      },
    })
    const payload = call.result?.structuredContent ?? call.result?.content?.[0]?.text
    expect(payload, JSON.stringify(call).slice(0, 500)).toBeTruthy()
    const parsed = typeof payload === 'string' ? JSON.parse(payload) : payload
    expect(parsed.status).toBe('pending_approval')
    expect(parsed.proposal_id).toBeTruthy()
    expect(parsed.executed).toBe(false)

    // 提案已落 Desktop 本地库，但**还没写业务数据**
    expect(countRecords()).toBe(0)
    expect(writer.list().length).toBe(1)

    // ---- 2. 用户在 Desktop 点确认（真实确认按钮的处理函数）----
    const decision = await service.confirmWriteWithLease(parsed.proposal_id as string)
    expect(decision.kind, JSON.stringify(decision)).toBe('executed')

    // ---- 3. 业务数据真的写进了 SQLite ----
    expect(countRecords()).toBe(1)
    const row = handle.sqlite
      .prepare('select title, note from records limit 1')
      .get() as { title: string; note: string }
    expect(row.title).toBe('来自 Claude 的远程写入')
    expect(row.note).toContain('真 Desktop')

    // ---- 4. Cloud 侧状态查询能看到这条提案 ----
    const status = await mcp('tools/call', {
      name: 'get_write_status',
      arguments: { proposal_id: parsed.proposal_id },
    })
    const statusPayload = status.result?.structuredContent ?? status.result?.content?.[0]?.text
    const statusParsed = typeof statusPayload === 'string' ? JSON.parse(statusPayload) : statusPayload
    expect(statusParsed.status ?? statusParsed.proposal_status).toBe('succeeded')

    // ---- 5. 幂等：同一 key 重放不产生第二条 ----
    // 参数必须逐字相同才构成「同一次请求」：摘要含参数，改一个字段就是新提案。
    const replay = await mcp('tools/call', {
      name: 'create_record',
      arguments: {
        carrier: 'text',
        title: '来自 Claude 的远程写入',
        note: '这条记录由真 Cloud 经真 WSS 转发到真 Desktop 写入本地 SQLite。',
        idempotency_key: 'e2e-live-write-1',
      },
    })
    const replayPayload = replay.result?.structuredContent ?? replay.result?.content?.[0]?.text
    const replayParsed = typeof replayPayload === 'string' ? JSON.parse(replayPayload) : replayPayload
    console.log('[e2e] replay ->', JSON.stringify(replayParsed))
    // 已执行的提案**不参与去重**（去重只针对仍在 pending 的重复），所以这里
    // 会新建一个提案——但没确认就绝不写库，记录数必须仍是 1。
    expect(replayParsed.proposal_id).not.toBe(parsed.proposal_id)
    expect(replayParsed.executed).toBe(false)
    expect(countRecords()).toBe(1)

    // 已知边界（`remote-write-service.ts` 文件头原文：「**不实现 L1**：
    // `create_record` 的 `idempotency_key` 仍只是工具参数，没有写进
    // `mcp_idempotency`。真正的持久幂等靠本文件的 proposal 表」）。
    //
    // 所以已执行的提案不参与去重：同参数重放会产生新提案，再确认就会写第二条。
    // 这条断言把该行为固定成事实——**不是**把它当正确，而是让它无法悄悄变化。
    // 重复写入的实际拦截点是「每次都要人在 Desktop 上确认」。
    const second = await service.confirmWriteWithLease(replayParsed.proposal_id as string)
    console.log('[e2e] second confirm ->', JSON.stringify(second))
    expect(second.kind).toBe('executed')
    expect(countRecords()).toBe(2)

    // ---- 6. create_tag：第二个写工具 ----
    const tagCall = await mcp('tools/call', {
      name: 'create_tag',
      arguments: { name: 'e2e-remote-tag' },
    })
    const tagPayload = tagCall.result?.structuredContent ?? tagCall.result?.content?.[0]?.text
    const tagParsed = typeof tagPayload === 'string' ? JSON.parse(tagPayload) : tagPayload
    expect(tagParsed.status).toBe('pending_approval')
    const tagDecision = await service.confirmWriteWithLease(tagParsed.proposal_id as string)
    console.log('[e2e] tag ->', JSON.stringify(tagDecision))
    expect(tagDecision.kind).toBe('executed')
    const tagRow = handle.sqlite
      .prepare('select name from record_tags where name = ?')
      .get('e2e-remote-tag') as { name: string } | undefined
    expect(tagRow?.name).toBe('e2e-remote-tag')

    // ---- 7. update_record：第三个写工具 ----
    const targetId = decision.kind === 'executed' ? decision.entityId : null
    expect(targetId).toBeTruthy()
    const updateCall = await mcp('tools/call', {
      name: 'update_record',
      arguments: { record_id: targetId as string, patch: { title: '被 Claude 改过的标题' } },
    })
    const updatePayload = updateCall.result?.structuredContent ?? updateCall.result?.content?.[0]?.text
    const updateParsed = typeof updatePayload === 'string' ? JSON.parse(updatePayload) : updatePayload
    expect(updateParsed.status).toBe('pending_approval')
    const updateDecision = await service.confirmWriteWithLease(updateParsed.proposal_id as string)
    console.log('[e2e] update ->', JSON.stringify(updateDecision))
    expect(updateDecision.kind).toBe('executed')
    const updated = handle.sqlite
      .prepare('select title from records where id = ?')
      .get(targetId as string) as { title: string }
    expect(updated.title).toBe('被 Claude 改过的标题')

    // ---- 8. ACK 补发：业务提交与完成确认是**分离**的两件事 ----
    //
    // `confirmWriteWithLease()` 里 ACK 是 fire-and-forget 的（业务已经
    // COMMIT，IPC 不该被网络往返拖住）。所以上面几个断言跑完时，最后一条
    // ACK 很可能还在 outbox 里——这恰恰是 5.5B 那个持久待办存在的理由。
    // 这里等到它清空，证明「没有丢，只是晚一点」。
    const outboxCount = () =>
      (handle.sqlite.prepare('select count(*) as n from mcp_ack_outbox').get() as { n: number }).n
    await waitFor(() => outboxCount() === 0, 15_000, 'ack outbox drained')
    expect(outboxCount()).toBe(0)
    console.log('[e2e] ack outbox drained')
  }, 90_000)
})
