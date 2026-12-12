import { testLease } from '../helpers/execution-lease'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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
import { createRemoteService, type RemoteService } from '../../src/main/remote/remote-service'
import {
  createDeviceStore,
  deviceStorePaths,
  generateDeviceKeyPair,
  writeRemoteState,
  type RemoteSecretBox
} from '../../src/main/remote/device-identity'
import type { WebSocketFactory } from '../../src/main/remote/link-client'
import type { TestWebSocket } from '../helpers/ws-client'
import { REMOTE_TOOLS, type RemoteGrant } from '../../src/shared/contracts/remote'
import {
  UNKNOWN_WRITE_POLICY,
  type RemoteWritePolicyState
} from '../../src/shared/contracts/remote-write'

/**
 * P2-B2B-3.2：**链路层**的写入策略与失效事件（可控 socket，真实状态机）。
 *
 * 这一组验证的是「Cloud 的一个帧，如何变成一台 Mac 上"点不动"的确认卡」：
 * `write_policy` / `grant_update(revoke)` / close 4003 三条路径，以及断线后
 * 策略回到未知。断言同时看 ack 字节、SQLite 状态、业务表行数与 confirm 结果。
 *
 * 刻意不用真实 WSS：这里要证明的是**没发生的事**（陈旧帧不复活、重复帧
 * 不重复失效、断线后不放行），那需要把每一帧的投递时机攥在手里。
 */

const USER = 'user-1'
const DEVICE_ID = 'dev-policy'
const DEVICE_TOKEN = 'bp_dev_policy_000000001'
const ALL_TOOLS = [...REMOTE_TOOLS]
const GRANT_ID = 'grt_a'

const GRANT_A: RemoteGrant = {
  grant_ctx: 'gc_a',
  grant_id: GRANT_ID,
  client_id: 'chatgpt',
  client_name: 'ChatGPT',
  scopes: ['records:read'] as RemoteGrant['scopes'],
  bound_user_id: USER,
  epoch: 1
}

type CloseCall = { code: number; reason: string }

type ControlledSocket = TestWebSocket & {
  url: string
  headers: Record<string, string>
  sentFrames: string[]
  closeCall: CloseCall | null
  open(): void
  deliver(raw: string): void
  finishClose(code: number, reason: string): void
}

function createControlledSocket(
  url: string,
  options: { headers?: Record<string, string> }
): ControlledSocket {
  const socket: ControlledSocket = {
    readyState: 0,
    protocol: '',
    url,
    headers: options.headers ?? {},
    sentFrames: [],
    closeCall: null,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data: string) {
      if (socket.readyState !== 1) throw new Error('socket is not open')
      socket.sentFrames.push(data)
    },
    close(code?: number, reason?: string) {
      socket.closeCall = { code: code ?? 1005, reason: reason ?? '' }
      socket.readyState = 3
    },
    open() {
      socket.readyState = 1
      socket.onopen?.({})
    },
    deliver(raw: string) {
      socket.onmessage?.({ data: raw })
    },
    finishClose(code: number, reason: string) {
      socket.readyState = 3
      socket.onclose?.({ code, reason, wasClean: false })
    }
  }
  return socket
}

type Harness = {
  sockets: ControlledSocket[]
  latest(): ControlledSocket
  factory: WebSocketFactory
}

function createHarness(): Harness {
  const sockets: ControlledSocket[] = []
  const factory: WebSocketFactory = (url, options) => {
    const socket = createControlledSocket(url, options ?? {})
    sockets.push(socket)
    return socket
  }
  return {
    sockets,
    factory,
    latest: () => {
      const socket = sockets[sockets.length - 1]
      if (!socket) throw new Error('no socket has been created')
      return socket
    }
  }
}

let dir: string
let handle: DatabaseHandle
let services: ToolServices
let service: RemoteService | null = null
let remoteWrite: RemoteWriteService
let harness: Harness
let logs: string[]
let currentUserId: string | null
let invalidated: { proposalIds: string[]; reason: string }[]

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

function recordRows(): number {
  return handle.db.select().from(recordsTable).all().length
}

function helloOkFrame(grants: RemoteGrant[] = [GRANT_A]): string {
  return JSON.stringify({
    v: 1,
    type: 'hello_ok',
    ts: Date.now(),
    connection_id: 'conn_policy',
    instance_id: 'test-gw',
    server_time: Date.now(),
    heartbeat_ms: 20_000,
    idle_timeout_ms: 60_000,
    max_inflight: 2,
    max_frame_bytes: 1024 * 1024,
    allowed_tools: ALL_TOOLS,
    grant_epoch: 1,
    grants
  })
}

function writePolicyFrame(enabled: boolean, epoch = 1_000): string {
  return JSON.stringify({
    v: 1,
    type: 'write_policy',
    ts: Date.now(),
    policy_epoch: epoch,
    enabled
  })
}

function revokeFrame(epoch = 2): string {
  return JSON.stringify({
    v: 1,
    type: 'grant_update',
    ts: Date.now(),
    grant_epoch: epoch,
    op: 'revoke',
    grant_ctx: 'gc_a',
    reason: 'user_revoked'
  })
}

function acks(socket: ControlledSocket): Array<Record<string, unknown>> {
  return socket.sentFrames
    .map((raw) => JSON.parse(raw) as Record<string, unknown>)
    .filter((frame) => frame.type === 'write_policy_ack' || frame.type === 'grant_update_ack')
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timeout; status=${JSON.stringify(service?.status())} logs=${JSON.stringify(logs)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'brewphase-policy-'))
  handle = openDatabase(join(dir, 'test.db'))
  const events = new ApplicationEvents()
  services = {
    records: new RecordService(handle.db, handle.deviceId, events, () => undefined),
    coffee: new CoffeeService(handle.db),
    canvas: new CanvasService(handle.db, handle.deviceId, events),
    workContexts: new WorkContextService(handle.db, events),
    personalDirection: new PersonalDirectionService(handle.db, events),
    agentJourneys: new AgentJourneyService(handle.db, events)
  }
  harness = createHarness()
  logs = []
  currentUserId = USER
  invalidated = []

  const store = createDeviceStore(deviceStorePaths(dir), memoryBox())
  const { privateKey } = generateDeviceKeyPair()
  await store.save({
    deviceId: DEVICE_ID,
    boundUserId: USER,
    cloudOrigin: 'https://cloud.test',
    deviceToken: DEVICE_TOKEN,
    privateKey,
    registeredAt: Date.now()
  })
  writeRemoteState(deviceStorePaths(dir), {
    version: 3,
    autoConnect: true,
    pauseReasons: [],
    cloudOrigin: 'https://cloud.test'
  })

  const grantGuardRef: { current: ((grantId: string) => import('../../src/main/remote/remote-write-guard').RemoteWriteGuardResult) | null } = { current: null }
  const writePolicyRef: { current: (() => RemoteWritePolicyState) | null } = { current: null }
  remoteWrite = new RemoteWriteService(handle.db, handle.deviceId, events, services, {
    grantGuard: (grantId) =>
      grantGuardRef.current?.(grantId) ?? { ok: false as const, reason: 'context_not_ready' as const },
    writePolicy: () => writePolicyRef.current?.() ?? UNKNOWN_WRITE_POLICY,
    onInvalidated: (event) => invalidated.push(event)
  })
  service = createRemoteService({
    db: handle.db,
    services,
    remoteWrite,
    grantGuardRef,
    writePolicyRef,
    currentUserId: () => currentUserId,
    baseDir: dir,
    cloudOrigin: 'https://cloud.test',
    secretBox: memoryBox(),
    webSocketFactory: harness.factory,
    clientVersion: '0.2.5-test',
    log: (line) => logs.push(line)
  })

})

afterEach(async () => {
  await service?.stop()
  service = null
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

function propose(): string {
  const result = remoteWrite.propose({
    grantId: GRANT_ID,
    clientId: 'chatgpt',
    toolName: 'create_record',
    params: { carrier: 'text', title: '远程创建', idempotency_key: 'k-policy' }
  })
  if (!result.ok) throw new Error(`propose failed: ${result.code}`)
  return result.proposal.proposalId
}

/** 开启 → 建 socket → hello_ok → 策略帧（可选）→ online。 */
async function goOnline(options: { policy?: boolean; grants?: RemoteGrant[] } = {}): Promise<ControlledSocket> {
  // `start()` 才装配 transport；`enable()` 只改意愿。顺序反了会一个 socket 都不建。
  await service!.start()
  await service!.enable()
  await waitFor(() => harness.sockets.length > 0, 2_000)
  const socket = harness.latest()
  socket.open()
  socket.deliver(helloOkFrame(options.grants))
  if (options.policy !== false) socket.deliver(writePolicyFrame(true))
  await waitFor(() => service!.status().linkState === 'online')
  return socket
}

describe('write_policy 帧', () => {
  it('enabled:true → 策略已知且允许，确认后业务表 1 行', async () => {
    const proposalId = propose()
    const socket = await goOnline()

    const ack = acks(socket).find((frame) => frame.type === 'write_policy_ack')
    expect(ack).toMatchObject({ applied: true, policy_epoch: 1_000 })

    const decision = remoteWrite.confirm(proposalId, testLease(handle.db, proposalId, handle.deviceId))
    expect(decision.kind).toBe('executed')
    expect(recordRows()).toBe(1)
  })

  it('enabled:false → 未执行的提案立刻失效（expired + 原因），零写入，ack applied', async () => {
    const proposalId = propose()
    const socket = await goOnline({ policy: false })

    socket.deliver(writePolicyFrame(false, 1_001))

    const row = handle.db
      .select()
      .from(mcpWriteOperations)
      .all()
      .find((item) => item.proposalId === proposalId)
    expect(row?.status).toBe('expired')
    expect(row?.invalidationReason).toBe('remote_write_disabled')
    expect(invalidated).toEqual([
      { proposalIds: [proposalId], reason: 'remote_write_disabled' }
    ])
    expect(acks(socket).some((frame) => frame.type === 'write_policy_ack' && frame.applied === true)).toBe(true)

    const decision = remoteWrite.confirm(proposalId, testLease(handle.db, proposalId, handle.deviceId))
    expect(decision.kind).toBe('refused')
    expect(recordRows()).toBe(0)
  })

  it('陈旧 epoch 帧被忽略：不会把已失效的提案"复活"，ack 记为 stale_ignored', async () => {
    const proposalId = propose()
    const socket = await goOnline({ policy: false })
    socket.deliver(writePolicyFrame(false, 2_000))
    expect(invalidated).toHaveLength(1)

    // 更旧的帧（epoch 1_000）即使说 enabled:true 也不能回退状态。
    socket.deliver(writePolicyFrame(true, 1_000))

    const staleAck = acks(socket).find((frame) => frame.reason === 'stale_ignored')
    expect(staleAck).toMatchObject({ applied: true, policy_epoch: 1_000 })

    const decision = remoteWrite.confirm(proposalId, testLease(handle.db, proposalId, handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('EXPIRED')
    expect(recordRows()).toBe(0)
  })

  it('重复投递 enabled:false 帧幂等：只失效一次、只通知一次', async () => {
    propose()
    const socket = await goOnline({ policy: false })
    socket.deliver(writePolicyFrame(false, 1_001))
    socket.deliver(writePolicyFrame(false, 1_002))
    expect(invalidated).toHaveLength(1)
    // 两帧各一个 ack（本用例没有在握手后额外下发策略帧）。
    expect(acks(socket).filter((frame) => frame.type === 'write_policy_ack')).toHaveLength(2)
  })

  it('断线后策略回到未知：确认被拒（AUTHORIZATION_UNAVAILABLE），零写入', async () => {
    const proposalId = propose()
    const socket = await goOnline()
    expect(remoteWrite.confirm(proposalId, testLease(handle.db, proposalId, handle.deviceId))).toMatchObject({ kind: 'executed' })
    expect(recordRows()).toBe(1)

    // 再建一条，然后断线。
    const second = remoteWrite.propose({
      grantId: GRANT_ID,
      clientId: 'chatgpt',
      toolName: 'create_record',
      params: { carrier: 'text', title: '断线后', idempotency_key: 'k-policy-2' }
    })
    if (!second.ok) throw new Error('propose failed')
    socket.finishClose(1006, 'network lost')

    const decision = remoteWrite.confirm(second.proposal.proposalId, testLease(handle.db, second.proposal.proposalId, handle.deviceId))
    expect(decision.kind).toBe('refused')
    if (decision.kind === 'refused') expect(decision.code).toBe('AUTHORIZATION_UNAVAILABLE')
    expect(recordRows()).toBe(1)
  })
})

describe('Grant 撤销帧', () => {
  it('revoke 该 grant 的待确认提案 → expired + grant_revoked，ack applied', async () => {
    const proposalId = propose()
    const socket = await goOnline()

    socket.deliver(revokeFrame(2))

    const row = handle.db
      .select()
      .from(mcpWriteOperations)
      .all()
      .find((item) => item.proposalId === proposalId)
    expect(row?.status).toBe('expired')
    expect(row?.invalidationReason).toBe('grant_revoked')
    expect(acks(socket).some((frame) => frame.type === 'grant_update_ack' && frame.applied === true)).toBe(true)
    expect(remoteWrite.confirm(proposalId, testLease(handle.db, proposalId, handle.deviceId)).kind).toBe('refused')
    expect(recordRows()).toBe(0)
  })
})

describe('设备撤销与快照收缩', () => {
  it('close 4003（device revoked）→ 全部未执行提案失效，原因 device_revoked', async () => {
    const proposalId = propose()
    const socket = await goOnline()

    socket.finishClose(4003, 'device revoked')
    await waitFor(() => service!.status().linkState === 'blocked')

    expect(invalidated.some((event) => event.reason === 'device_revoked')).toBe(true)
    const row = handle.db
      .select()
      .from(mcpWriteOperations)
      .all()
      .find((item) => item.proposalId === proposalId)
    expect(row?.invalidationReason).toBe('device_revoked')
    expect(recordRows()).toBe(0)
  })

  it('重连后 hello_ok 快照里没有该 grant → 视为已撤销并失效', async () => {
    const proposalId = propose()
    const first = await goOnline()
    first.finishClose(1006, 'network lost')
    await waitFor(() => service!.status().linkState !== 'online')

    // 第二次连接：Cloud 不再下发这条 grant。
    await waitFor(() => harness.sockets.length >= 2, 3_000)
    const second = harness.latest()
    second.open()
    second.deliver(helloOkFrame([]))

    await waitFor(() => invalidated.some((event) => event.reason === 'grant_revoked'), 3_000)
    const row = handle.db
      .select()
      .from(mcpWriteOperations)
      .all()
      .find((item) => item.proposalId === proposalId)
    expect(row?.status).toBe('expired')
    expect(row?.invalidationReason).toBe('grant_revoked')
  })
})
