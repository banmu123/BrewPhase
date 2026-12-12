import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase, type DatabaseHandle } from '../../src/main/database/client'
import { ApplicationEvents } from '../../src/main/application/events/application-events'
import { RecordService } from '../../src/main/application/records/record-service'
import { CoffeeService } from '../../src/main/application/coffee/coffee-service'
import { CanvasService } from '../../src/main/application/canvas/canvas-service'
import { WorkContextService } from '../../src/main/application/work-context/work-context-service'
import { PersonalDirectionService } from '../../src/main/application/personal-direction/personal-direction-service'
import { AgentJourneyService } from '../../src/main/application/agent-journey/agent-journey-service'
import type { ToolServices } from '../../src/main/application/mcp-tools/tool-services'
import { mcpOperationLog } from '../../src/main/database/schema'
import { createRemoteService, type RemoteService } from '../../src/main/remote/remote-service'
import {
  createDeviceStore,
  deviceStorePaths,
  readRemoteState,
  generateDeviceKeyPair,
  type RemoteSecretBox
} from '../../src/main/remote/device-identity'
import { computeRequestHash } from '../../src/main/remote/request-handler'
import { createHttpDeviceRegistrar, type DeviceRegistrarFactory } from '../../src/main/remote/registration'
import { startMockGateway, publicKeyOf, MOCK_DEVICE_TOKEN, type MockGateway } from '../helpers/mock-gateway'
import { testWebSocketFactory, type TestWebSocket } from '../helpers/ws-client'
import type { WebSocketFactory } from '../../src/main/remote/link-client'
import { buildStatus, createLinkState } from '../../src/main/remote/link-state'
import { REMOTE_CACHE_TTL_MS, REMOTE_CHANNELS, type RemoteGrant } from '../../src/shared/contracts/remote'

/**
 * P2-1 故障注入：在「依赖注入 / 现有 mock 机制」的边界上制造同步异常。
 *
 * - `execute`：让 `executeTool` 抛一次——此时 `beginInflight` 已完成，
 *   异常发生在占位之后（准入链第 11 步），用于验证占位收敛；
 * - `lookup`：让准入链第 4 步的 `lookupGrant` 抛一次——此时还没查缓存，
 *   用于验证「异常兜底不删既有 done 结果」。
 *
 * 标志位用完自动复位，`beforeEach` 再兜底清零，避免失败用例把故障泄漏给
 * 后续用例。`marker` 是必须**不出现**在任何 res 帧与日志里的异常文本。
 */
const faultState = vi.hoisted(() => ({
  execute: false,
  lookup: false,
  marker: 'SECRET_internal_fault_marker_9f2b'
}))

vi.mock('../../src/main/application/mcp-tools/tool-executor', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/main/application/mcp-tools/tool-executor')>()
  return {
    ...actual,
    executeTool: ((...args: Parameters<typeof actual.executeTool>) => {
      if (faultState.execute) {
        faultState.execute = false
        throw new Error(faultState.marker)
      }
      return actual.executeTool(...args)
    }) as typeof actual.executeTool
  }
})

vi.mock('../../src/main/remote/grant-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/remote/grant-context')>()
  return {
    ...actual,
    lookupGrant: ((
      state: Parameters<typeof actual.lookupGrant>[0],
      ctx: Parameters<typeof actual.lookupGrant>[1]
    ) => {
      if (faultState.lookup) {
        faultState.lookup = false
        throw new Error(faultState.marker)
      }
      return actual.lookupGrant(state, ctx)
    }) as typeof actual.lookupGrant
  }
})

/**
 * RemoteService 端到端。
 *
 * 用**真实 WSS**（`tests/helpers/ws-client.ts` 提供的最小客户端：真发
 * `Authorization` 头、真掩码、真关闭握手）连本地 Mock Gateway，验证：
 * 握手 → hello_ok 安装 → req 准入 → executeTool → 审计 → res，
 * 以及 close code 分级、grant_update / ack、serviceable 上报。
 */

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

/** 一个标准的「ChatGPT 有 records:read」授权，多个用例共用。 */
const GRANT_A = {
  grantCtx: 'gc_a',
  grantId: 'grt_a',
  clientId: 'chatgpt',
  clientName: 'ChatGPT',
  scopes: ['records:read'] as RemoteGrant['scopes'],
  boundUserId: USER,
  epoch: 1
}

let dir: string
let handle: DatabaseHandle
let services: ToolServices
let service: RemoteService | null = null
let gateway: MockGateway | null = null
let gatewayUrl: string
let currentUserId: string | null

/** 内存版 safeStorage（真实 Electron 的加密在 Spike 里验证过）。 */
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

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'brewphase-remote-e2e-'))
  handle = openDatabase(join(dir, 'test.db'))
  const events = new ApplicationEvents()
  services = {
    records: new RecordService(handle.db, handle.deviceId, events, () => undefined),
    coffee: new CoffeeService(handle.db),
    canvas: new CanvasService(handle.db, handle.deviceId, events),
    workContexts: new WorkContextService(handle.db, events),
    personalDirection: new PersonalDirectionService(handle.db, events),
    agentJourneys: new AgentJourneyService(handle.db, events),
  }
  currentUserId = USER
  gateway = null
  service = null
  // 故障注入不跨用例泄漏（失败用例可能没消费掉标志位）。
  faultState.execute = false
  faultState.lookup = false
})

afterEach(async () => {
  await service?.stop()
  service = null
  await gateway?.stop()
  gateway = null
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

/** 预置一份设备凭据（等价于「已配对」状态）。 */
async function seedDevice(
  options: {
    cloudOrigin?: string
    boundUserId?: string
    /**
     * P2-B2B-5.6.3：凭据到期时间。
     *
     * 传入一个**已过期**的值，`rotationDue()` 就会在首次握手成功后立刻为真，
     * 于是 `handleHelloOk()` 里的 `void rotateCredentials('online')` 会拉起一次
     * 真实轮换——配合 `gateway.holdRotations()` 就能拿到一个可控的
     * `rotation.promise` 窗口，而不是靠同步 Mock 假装有竞态。
     */
    tokenExpiresAt?: number | null
  } = {}
) {
  const paths = deviceStorePaths(dir)
  const store = createDeviceStore(paths, memoryBox())
  const { privateKey } = generateDeviceKeyPair()
  const saved = await store.save({
    deviceId: 'dev-1',
    boundUserId: options.boundUserId ?? USER,
    cloudOrigin: options.cloudOrigin ?? gatewayUrl,
    deviceToken: MOCK_DEVICE_TOKEN,
    privateKey,
    registeredAt: Date.now(),
    tokenExpiresAt: options.tokenExpiresAt ?? null
  })
  expect(saved.ok).toBe(true)
  const publicKey = publicKeyOf(privateKey)
  // Mock 侧要拿到公钥才能验签（等价于 Cloud 注册时存下 public_key）。
  gateway?.trustDevicePublicKey(publicKey)
  return { privateKey, publicKey, paths }
}

/** 等 diagnose() 的某个字段满足条件（`lastCloseCode` 不在 status 里）。 */
async function waitForDiagnosis(
  target: RemoteService,
  predicate: (diagnosis: ReturnType<RemoteService['diagnose']>) => boolean,
  timeoutMs = 5_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate(target.diagnose())) {
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for diagnosis; last=${JSON.stringify(target.diagnose())}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** 打开开关（等价于用户已授权范围）。 */
async function enableSwitch(paths: ReturnType<typeof deviceStorePaths>, origin = gatewayUrl) {
  const { writeRemoteState } = await import('../../src/main/remote/device-identity')
  const { REMOTE_WRITE_CONTRACT_VERSION } = await import('../../src/shared/contracts/remote-write')
  // P2-B2B-5.5A：开关打开的同时视为当前账户已确认撤销契约——否则 `enable()`
  // 会被主进程拒绝，而这一组用例考的是连接代际，不是确认流程。
  writeRemoteState(paths, {
    version: 3,
    autoConnect: true,
    pauseReasons: [],
    cloudOrigin: origin,
    writeContract: {
      version: REMOTE_WRITE_CONTRACT_VERSION,
      acceptedAtMs: Date.now(),
      userId: USER
    }
  })
}

function makeService(overrides: {
  baseDir?: string
  cloudOrigin?: string
  onChanged?: (status: unknown) => void
  /**
   * 覆盖 WebSocket 工厂。
   *
   * `lastError` 的来源之一是 `onError`，而它只能由真实的 socket 事件驱动。
   * 注入一个「先失败、后成功」的工厂，才能在同一个 service 实例上验证
   * 「错误被保留 → 握手成功后被清除」这条完整链路，而不是靠两个实例各自
   * 起始为 null 来假装测过。
   */
  webSocketFactory?: WebSocketFactory
  /** 覆盖调试日志（默认丢弃；cancel 诊断事件与异常兜底日志的断言用）。 */
  log?: (line: string) => void
  /**
   * P2-B2B-5.6.3：注入真实 HTTP registrar。
   *
   * 不注入时 `performRotation()` 第一行就 `return`（`!registrar`），
   * `rotation.promise` 会立刻 resolve——那样 `prepareForSignOut()` 里的
   * `await rotation.promise` 就不存在窗口，竞态测试会变成假阳性。
   */
  registrar?: DeviceRegistrarFactory
} = {}): RemoteService {
  return createRemoteService({
    db: handle.db,
    services,
    currentUserId: () => currentUserId,
    baseDir: overrides.baseDir ?? dir,
    cloudOrigin: overrides.cloudOrigin ?? gatewayUrl,
    secretBox: memoryBox(),
    // 测试环境没有 electron.net，而带 Authorization 头的连接必须有人真的把头发出去。
    // 这个工厂是一个最小 WS 客户端（真发头、真掩码、真关闭握手）。
    webSocketFactory: overrides.webSocketFactory ?? testWebSocketFactory,
    clientVersion: '0.1.4-test',
    registrar: overrides.registrar,
    onChanged: overrides.onChanged as never,
    log: overrides.log ?? (() => undefined)
  })
}

describe('默认关闭：零出站连接', () => {
  it('未开启时不建 socket、不解析凭据即可启动', async () => {
    gateway = await startMockGateway({})
    gatewayUrl = gateway!.url
    const { paths } = await seedDevice()

    service = makeService()
    await service.start()

    const status = service.status()
    expect(status.enabled).toBe(false)
    expect(status.linkState).toBe('idle')
    // 关键：一次握手都不该发生。
    expect(gateway!.connections).toBe(0)
    expect(gateway!.received).toHaveLength(0)
    void paths
  })

  it('enable 之后才连，且握手用真实 Ed25519 签名通过验签', async () => {
    // 顺序很重要：先有密钥对，Mock 才能装上对应公钥去验签。
    const { privateKey, publicKey } = generateDeviceKeyPair()
    gateway = await startMockGateway({ devicePublicKey: publicKey })
    gatewayUrl = gateway.url
    const paths = deviceStorePaths(dir)
    const store = createDeviceStore(paths, memoryBox())
    const saved = await store.save({
      deviceId: 'dev-1',
      boundUserId: USER,
      cloudOrigin: gatewayUrl,
      deviceToken: MOCK_DEVICE_TOKEN,
      privateKey,
      registeredAt: Date.now()
    })
    expect(saved.ok).toBe(true)
    await enableSwitch(paths)

    service = makeService()
    await service.start()

    const hello = await gateway!.waitFor((frame) => frame.type === 'hello')
    expect(hello.serviceable).toBe(true)
    expect(hello.device_id).toBe('dev-1')
    expect(gateway!.helloVerified).toBe(true)
  })
})

describe('握手与 serviceable 上报方向', () => {
  it('hello_ok 安装后进入 online，并上报了 serviceable（hello 里带，不是 hello_ok）', async () => {
    gateway = await startMockGateway({
      grants: [
        {
          grantCtx: 'gc_a',
          grantId: 'grt_a',
          clientId: 'chatgpt',
          clientName: 'ChatGPT',
          scopes: ['records:read', 'tags:read', 'coffee:read', 'canvas:read'],
          boundUserId: USER,
          epoch: 1
        }
      ],
      allowedTools: ALL_TOOLS,
      grantEpoch: 5
    })
    gatewayUrl = gateway!.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)

    service = makeService()
    await service.start()

    await gateway!.waitFor((frame) => frame.type === 'hello')
    const status = await waitForStatus(service, (s) => s.linkState === 'online')
    expect(status.linkState).toBe('online')
    expect(status.serviceable).toBe(true)
    expect(status.grants).toHaveLength(1)
    expect(status.grants[0].clientName).toBe('ChatGPT')
    expect(status.grantEpoch).toBe(5)

    // hello_ok 里没有 serviceable 字段（方向不可反）
    const helloOk = gateway!.received.find((frame) => frame.type === 'hello')
    expect(helloOk).toBeDefined()
    // Desktop 发出的 hello 也没有 allowed_tools（不上报工具清单）
    expect(helloOk).not.toHaveProperty('allowed_tools')
  })

  it('开关关掉后上报 status{serviceable:false}', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway!.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)

    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')

    await service.disable()
    // hello_ok 之后已上报过 serviceable=true，必须等值为 false 的那一条。
    const statusFrame = await gateway!.waitFor(
      (frame) => frame.type === 'status' && frame.serviceable === false
    )
    expect(statusFrame.serviceable).toBe(false)
    expect(statusFrame.reason).toBe('remote_disabled')
  })
})

describe('完整调用链：req → 准入 → executeTool → res → 审计', () => {
  async function bootstrap() {
    gateway = await startMockGateway({
      grants: [
        {
          grantCtx: 'gc_a',
          grantId: 'grt_a',
          clientId: 'chatgpt',
          clientName: 'ChatGPT',
          scopes: ['records:read', 'tags:read', 'coffee:read', 'canvas:read'],
          boundUserId: USER,
          epoch: 1
        }
      ],
      allowedTools: ALL_TOOLS,
      grantEpoch: 5
    })
    gatewayUrl = gateway!.url
    const seeded = await seedDevice()
    await enableSwitch(seeded.paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')
    return seeded
  }

  it('list_beans 成功：返回数据 + 写 1 行审计（client_id=remote:dev-1）', async () => {
    await bootstrap()

    gateway!.sendReq({
      id: 'req-1',
      tool: 'list_beans',
      args: {},
      grantCtx: 'gc_a',
      requestHash: computeRequestHash({ v: 1, tool: 'list_beans', arguments: {} })
    })

    const res = await gateway!.waitForRes('req-1')
    expect(res.ok).toBe(true)
    expect(res.data).toBeDefined()

    const rows = handle.db.select().from(mcpOperationLog).all()
    expect(rows).toHaveLength(1)
    expect(rows[0].clientId).toBe('remote:dev-1')
    expect(rows[0].toolName).toBe('list_beans')
    expect(rows[0].success).toBe(true)
  })

  it('同 id 同 hash 重投 → 回放且 meta.cached=true，业务只执行一次', async () => {
    await bootstrap()
    const hash = computeRequestHash({ v: 1, tool: 'list_canvases', arguments: {} })
    gateway!.sendReq({ id: 'req-c', tool: 'list_canvases', args: {}, grantCtx: 'gc_a', requestHash: hash })
    const first = await gateway!.waitForRes('req-c')
    expect(first.meta).toMatchObject({ cached: false })

    gateway!.sendReq({ id: 'req-c', tool: 'list_canvases', args: {}, grantCtx: 'gc_a', requestHash: hash })
    // 第二次也回同一个 id，等一个新的 res 出现（received 里会有两条 res）
    await waitFor(() => gateway!.received.filter((f) => f.type === 'res' && f.id === 'req-c').length >= 2)
    const results = gateway!.received.filter((f) => f.type === 'res' && f.id === 'req-c')
    expect(results[1].meta).toMatchObject({ cached: true })
    // 两次读取 = 两行审计（回放也是一次真实读取）
    expect(handle.db.select().from(mcpOperationLog).all()).toHaveLength(2)
  })

  it('未授权工具 → TOOL_NOT_ALLOWED，零业务调用', async () => {
    await bootstrap()
    gateway!.sendReq({
      id: 'req-w',
      tool: 'create_record',
      args: { carrier: 'text', idempotency_key: 'x' },
      grantCtx: 'gc_a',
      requestHash: computeRequestHash({ v: 1, tool: 'create_record', arguments: { carrier: 'text', idempotency_key: 'x' } })
    })
    const res = await gateway!.waitForRes('req-w')
    expect(res.ok).toBe(false)
    expect((res.error as { code: string }).code).toBe('TOOL_NOT_ALLOWED')
  })

  it('未知 grant_ctx → GRANT_CONTEXT_INVALID', async () => {
    await bootstrap()
    gateway!.sendReq({
      id: 'req-g',
      tool: 'list_beans',
      args: {},
      grantCtx: 'gc_nope',
      requestHash: computeRequestHash({ v: 1, tool: 'list_beans', arguments: {} })
    })
    const res = await gateway!.waitForRes('req-g')
    expect(res.ok).toBe(false)
    expect((res.error as { code: string }).code).toBe('GRANT_CONTEXT_INVALID')
  })

  it('参数错误 → INVALID_ARGUMENTS', async () => {
    await bootstrap()
    gateway!.sendReq({
      id: 'req-bad',
      tool: 'search_records',
      args: { limit: 9999 },
      grantCtx: 'gc_a',
      requestHash: computeRequestHash({ v: 1, tool: 'search_records', arguments: { limit: 9999 } })
    })
    const res = await gateway!.waitForRes('req-bad')
    expect(res.ok).toBe(false)
    expect((res.error as { code: string }).code).toBe('INVALID_ARGUMENTS')
  })

  it('res 里不含参数与结果之外的东西（没有 token / 私钥）', async () => {
    await bootstrap()
    gateway!.sendReq({
      id: 'req-safe',
      tool: 'list_beans',
      args: {},
      grantCtx: 'gc_a',
      requestHash: computeRequestHash({ v: 1, tool: 'list_beans', arguments: {} })
    })
    await gateway!.waitForRes('req-safe')
    const json = JSON.stringify(gateway!.received)
    expect(json).not.toContain('bp_dev_')
    expect(json).not.toContain('privateKey')
    // hello 里有 device_id 是协议要求，但没有公钥/私钥
    expect(json).not.toContain('pkcs8')
  })
})

describe('grant_update / ack 与撤销（ST-21 / ST-23）', () => {
  async function bootstrapWithTwoGrants() {
    gateway = await startMockGateway({
      grants: [
        {
          grantCtx: 'gc_a',
          grantId: 'grt_a',
          clientId: 'chatgpt',
          clientName: 'ChatGPT',
          scopes: ['records:read'],
          boundUserId: USER,
          epoch: 1
        },
        {
          grantCtx: 'gc_b',
          grantId: 'grt_b',
          clientId: 'cursor',
          clientName: 'Cursor',
          scopes: ['records:read'],
          boundUserId: USER,
          epoch: 1
        }
      ],
      allowedTools: ALL_TOOLS,
      grantEpoch: 5
    })
    gatewayUrl = gateway!.url
    const seeded = await seedDevice()
    await enableSwitch(seeded.paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')
    return seeded
  }

  it('install 生效并回 ack{applied:true}', async () => {
    await bootstrapWithTwoGrants()
    gateway!.sendGrantUpdate({
      grantEpoch: 6,
      op: 'install',
      grant: {
        grantCtx: 'gc_c',
        grantId: 'grt_c',
        clientId: 'claude',
        clientName: 'Claude',
        scopes: ['coffee:read'],
        boundUserId: USER,
        epoch: 1
      }
    })
    const ack = await gateway!.waitFor((frame) => frame.type === 'grant_update_ack')
    expect(ack.applied).toBe(true)
    expect(ack.grant_epoch).toBe(6)

    const status = await waitForStatus(service!, (s) => s.grants.length === 3)
    expect(status.grants.map((g) => g.clientId).sort()).toEqual(['chatgpt', 'claude', 'cursor'])
  })

  it('重复 epoch 被幂等丢弃，但仍回 ack', async () => {
    await bootstrapWithTwoGrants()
    gateway!.sendGrantUpdate({ grantEpoch: 5, op: 'revoke', grantCtx: 'gc_a' })
    const ack = await gateway!.waitFor((frame) => frame.type === 'grant_update_ack')
    expect(ack.applied).toBe(true)
    // 状态没变：还是两个 grant
    expect(service!.status().grants).toHaveLength(2)
  })

  it('撤销 A 后 A 的 req 被拒，B 不受影响（ST-21）', async () => {
    await bootstrapWithTwoGrants()

    // 先在 A 上成功一次，让缓存有值
    gateway!.sendReq({
      id: 'req-a1',
      tool: 'list_beans',
      args: {},
      grantCtx: 'gc_a',
      requestHash: computeRequestHash({ v: 1, tool: 'list_beans', arguments: {} })
    })
    // gc_a 只有 records:read，所以这里应该 SCOPE_DENIED —— 换个工具验证 B
    await gateway!.waitForRes('req-a1')

    gateway!.sendReq({
      id: 'req-b1',
      tool: 'search_records',
      args: {},
      grantCtx: 'gc_b',
      requestHash: computeRequestHash({ v: 1, tool: 'search_records', arguments: {} })
    })
    const okB = await gateway!.waitForRes('req-b1')
    expect(okB.ok).toBe(true)

    // 撤销 A
    gateway!.sendGrantUpdate({ grantEpoch: 6, op: 'revoke', grantCtx: 'gc_a' })
    await gateway!.waitFor((frame) => frame.type === 'grant_update_ack')

    gateway!.sendReq({
      id: 'req-a2',
      tool: 'search_records',
      args: {},
      grantCtx: 'gc_a',
      requestHash: computeRequestHash({ v: 1, tool: 'search_records', arguments: {} })
    })
    const afterRevoke = await gateway!.waitForRes('req-a2')
    expect(afterRevoke.ok).toBe(false)
    expect((afterRevoke.error as { code: string }).code).toBe('GRANT_CONTEXT_INVALID')

    // B 仍然可用
    gateway!.sendReq({
      id: 'req-b2',
      tool: 'search_records',
      args: {},
      grantCtx: 'gc_b',
      requestHash: computeRequestHash({ v: 1, tool: 'search_records', arguments: {} })
    })
    const stillB = await gateway!.waitForRes('req-b2')
    expect(stillB.ok).toBe(true)
  })
})

describe('close code 分级（协议 §10.3）', () => {
  it('4003（设备撤销）→ blocked 且不重连', async () => {
    gateway = await startMockGateway({ closeAfterHello: 4003 })
    gatewayUrl = gateway!.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)

    service = makeService()
    await service.start()

    const status = await waitForStatus(service, (s) => s.linkState === 'blocked')
    expect(status.linkState).toBe('blocked')
    // 原因必须可见：用户要知道是「设备被撤销」，而不是笼统的「不可用」。
    expect(status.blockedReason ?? '').toContain('revoked')
    expect(status.needsReauth).toBe(true)

    const connectionsAfterBlock = gateway!.connections
    // 给足时间，确认没有重连
    await new Promise((resolve) => setTimeout(resolve, 1200))
    expect(gateway!.connections).toBe(connectionsAfterBlock)
  })

  it('4002（版本不兼容）→ blocked，零重连', async () => {
    gateway = await startMockGateway({ protocolVersion: 2 })
    gatewayUrl = gateway!.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)

    service = makeService()
    await service.start()

    await waitForStatus(service, (s) => s.linkState === 'blocked')
    const connections = gateway!.connections
    await new Promise((resolve) => setTimeout(resolve, 1200))
    expect(gateway!.connections).toBe(connections)
  })
})

describe('退出与清理', () => {
  it('stop() 后 socket 关闭、定时器清掉、状态回 idle', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway!.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')

    await service.stop()
    expect(service.status().linkState).toBe('idle')
    expect(service.diagnose().socketOpen).toBe(false)
    // 缓存被清空
    expect(service.diagnose().cacheEntries).toBe(0)
  })

  it('forget() 删除凭据并把代际号 +1', async () => {
    gateway = await startMockGateway({})
    gatewayUrl = gateway!.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()

    const store = createDeviceStore(paths, memoryBox())
    const before = store.currentGeneration()

    const status = await service.forget()
    expect(status.deviceId).toBeNull()
    expect(status.enabled).toBe(false)
    // S10：忘记设备必须清空连接意愿，否则下一台设备会继承旧的自动连接状态。
    expect(readRemoteState(paths).autoConnect).toBe(false)
    expect(readRemoteState(paths).pauseReasons).toEqual([])
    expect(store.currentGeneration()).toBe(before + 1)
    expect((await store.load()).status).toBe('empty')
  })

  it('用户切换后启动：blocked + 零出站连接（ST-4 / ST-17）', async () => {
    gateway = await startMockGateway({})
    gatewayUrl = gateway!.url
    const { paths } = await seedDevice({ boundUserId: 'user-old' })
    await enableSwitch(paths)

    // 当前登录的是另一个人
    currentUserId = 'user-new'

    service = makeService()
    await service.start()

    const status = service.status()
    expect(status.linkState).toBe('blocked')
    expect(status.needsReauth).toBe(true)
    expect(gateway!.connections).toBe(0)
  })
})

describe('cloudOrigin 不匹配（ST-31）', () => {
  it('保存的 origin 与当前不同 → 不建连、不发送旧凭据', async () => {
    gateway = await startMockGateway({})
    gatewayUrl = gateway!.url
    // 设备是在别的后端配对的
    const { paths } = await seedDevice({ cloudOrigin: 'https://other-cloud.example.com' })
    await enableSwitch(paths, 'https://other-cloud.example.com')

    // 但当前配置指向这个 Mock
    service = makeService({ cloudOrigin: gatewayUrl })
    await service.start()

    const status = service.status()
    expect(status.linkState).toBe('blocked')
    expect(gateway!.connections).toBe(0)
    expect(gateway!.received).toHaveLength(0)
  })
})

// MARK: - 工具

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 4_000,
  intervalMs = 20
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timeout waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

async function waitForStatus(
  service: RemoteService,
  predicate: (status: ReturnType<RemoteService['status']>) => boolean,
  timeoutMs = 4_000
): Promise<ReturnType<RemoteService['status']>> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const status = service.status()
    if (predicate(status)) return status
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for status; last=${JSON.stringify(status)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('运行时账户切换（ST-4 的运行时版本）', () => {
  it('在线期间切换用户 → 立即 blocked、断开、清缓存与上下文', async () => {
    gateway = await startMockGateway({
      grants: [
        {
          grantCtx: 'gc_a',
          grantId: 'grt_a',
          clientId: 'chatgpt',
          clientName: 'ChatGPT',
          scopes: ['records:read'],
          boundUserId: USER,
          epoch: 1
        }
      ],
      allowedTools: ALL_TOOLS,
      grantEpoch: 5
    })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')

    // 先在缓存里放一条结果
    gateway.sendReq({
      id: 'req-before',
      tool: 'search_records',
      args: {},
      grantCtx: 'gc_a',
      requestHash: computeRequestHash({ v: 1, tool: 'search_records', arguments: {} })
    })
    await gateway.waitForRes('req-before')
    expect(service.diagnose().cacheEntries).toBe(1)

    // 用户换了账户
    currentUserId = 'user-other'
    await service.reconcile()

    const status = service.status()
    expect(status.linkState).toBe('blocked')
    expect(status.blockedReason).toContain('differs')
    expect(status.needsReauth).toBe(true)
    expect(status.grants).toHaveLength(0)
    // 断连并清缓存：不能让新用户看到上一个用户的缓存结果。
    expect(service.diagnose().socketOpen).toBe(false)
    expect(service.diagnose().cacheEntries).toBe(0)
  })

  it('切回原用户不会自动恢复：blocked 是终态，需要用户处理', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')

    currentUserId = 'user-other'
    await service.reconcile()
    expect(service.status().linkState).toBe('blocked')

    // 切回来也不自动重连——避免「账户抖动」导致反复建立又断开。
    currentUserId = USER
    await service.reconcile()
    expect(service.status().linkState).toBe('blocked')
  })
})

describe('Cloud 不可达时的本地清理（ST-14）', () => {
  it('Mock 已停：forget 仍完成本地清理（删凭据 + 代际号 +1）', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')

    // Cloud 突然不可达
    await gateway.stop()
    gateway = null

    const store = createDeviceStore(paths, memoryBox())
    const before = store.currentGeneration()
    const status = await service.forget()

    // 本地清理必须完整完成，不因为 Cloud 不可达而半途而废。
    expect(status.deviceId).toBeNull()
    expect(status.enabled).toBe(false)
    expect((await store.load()).status).toBe('empty')
    expect(store.currentGeneration()).toBe(before + 1)
  })

  it('Cloud 不可达时断开不影响本地状态机回到 idle', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')

    await gateway.stop()
    gateway = null

    await service.stop()
    expect(service.status().linkState).toBe('idle')
    expect(service.diagnose().socketOpen).toBe(false)
  })
})

describe('心跳看门狗（不能等第一条 ping）', () => {
  it('握手成功但 Cloud 从不发 ping → 到 idle_timeout 主动关闭 4008', async () => {
    // idle_timeout 设得很小；看门狗本身最快 1s 检查一次。
    gateway = await startMockGateway({
      allowedTools: ALL_TOOLS,
      grantEpoch: 1,
      heartbeatMs: 200,
      idleTimeoutMs: 150
    })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()

    await waitForStatus(service, (s) => s.linkState === 'online')
    // 一次 ping 都不发（模拟 NAT 半开 / LB 掉表）。
    // 注意 lastCloseCode / lastCloseReason 只在 diagnose() 里，status() 不含它们。
    await waitForDiagnosis(service, (d) => d.lastCloseCode === 4008, 6_000)
    expect(service.diagnose().lastCloseReason).toContain('heartbeat')
  })

  it('收到 ping 就会续命（不会误判超时）', async () => {
    gateway = await startMockGateway({
      allowedTools: ALL_TOOLS,
      grantEpoch: 1,
      heartbeatMs: 200,
      idleTimeoutMs: 400
    })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')

    for (let i = 0; i < 5; i += 1) {
      gateway.sendPing(i + 1)
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
    // 5 × 300ms > 400ms 的 idle_timeout，一直有 ping 就不该断。
    expect(service.diagnose().lastCloseCode).toBeNull()
    expect(service.status().linkState).toBe('online')
  })
})

describe('draining', () => {
  it('收到 drain 后拒绝新 req（DEVICE_BUSY），且不执行、不审计', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')

    let calls = 0
    const original = services.records.searchForMcp
    services.records.searchForMcp = ((input) => {
      calls += 1
      return original(input)
    }) as typeof services.records.searchForMcp
    try {
      gateway.sendDrain(0)
      await waitForStatus(service, (s) => s.linkState === 'draining')

      const args = {}
      gateway.sendReq({
        id: 'req-drain',
        tool: 'search_records',
        args,
        grantCtx: 'gc_a',
        requestHash: computeRequestHash({ v: 1, tool: 'search_records', arguments: args })
      })
      const res = await gateway.waitForRes('req-drain')
      expect(res.ok).toBe(false)
      expect((res.error as { code: string }).code).toBe('DEVICE_BUSY')
      expect(calls).toBe(0)
    } finally {
      services.records.searchForMcp = original
    }
  })
})

describe('连接尝试的代际隔离', () => {
  it('快速 disable → enable 只保留一条连接，且状态收敛到 online', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')

    // 连开三次又关：每次都会让上一次的握手尝试失效。
    await service.disable()
    const p1 = service.enable()
    await service.disable()
    const p2 = service.enable()
    await Promise.all([p1, p2])

    await waitForStatus(service, (s) => s.linkState === 'online')
    expect(service.diagnose().socketOpen).toBe(true)
    // 只有最后一次尝试留下了连接；旧尝试既没发 hello，也没把新 socket 关掉。
    const hellos = gateway.received.filter((frame) => frame.type === 'hello')
    expect(hellos.length).toBe(gateway.connections)
  })
})

describe('帧上限协商（Cloud 只能收紧）', () => {
  it('超过 Cloud 下发的 max_frame_bytes → close 4009，且不进业务层', async () => {
    gateway = await startMockGateway({
      allowedTools: ALL_TOOLS,
      grantEpoch: 1,
      // 让 Cloud 声明一个很小的上限，验证它真的生效。
      maxFrameBytes: 512
    })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')

    // 一条 1 KiB 的帧（远超 512）——用未知 type，确保「即使认识也不会执行」。
    gateway.send({ v: 1, type: 'noise', blob: 'a'.repeat(1024) })
    await waitForDiagnosis(service, (d) => d.lastCloseCode === 4009, 5_000)
    expect(service.diagnose().lastCloseReason).toContain('frame too large')
  })
})

describe('畸形帧：协议 §2.2 要求「必须回话」', () => {
  it('req 带未知键 → PROTOCOL_VIOLATION，不执行、不写缓存、不改授权状态', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1, grants: [GRANT_A] })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')

    let calls = 0
    const original = services.records.searchForMcp
    services.records.searchForMcp = ((input) => {
      calls += 1
      return original(input)
    }) as typeof services.records.searchForMcp
    try {
      // 未知键 `surprise`：闭合键集必须拒绝。
      gateway.send({
        v: 1,
        type: 'req',
        id: 'req-bad-key',
        ts: Date.now(),
        tool: 'search_records',
        arguments: {},
        request_hash: computeRequestHash({ v: 1, tool: 'search_records', arguments: {} }),
        deadline_ms: Date.now() + 10_000,
        grant_ctx: 'gc_a',
        surprise: true
      })

      const res = await gateway.waitForRes('req-bad-key')
      expect(res.ok).toBe(false)
      expect((res.error as { code: string }).code).toBe('PROTOCOL_VIOLATION')
      expect((res.error as { retryable: boolean }).retryable).toBe(false)
      // 一个字节的业务代码都没跑，缓存也没被污染。
      expect(calls).toBe(0)
      expect(service.diagnose().cacheEntries).toBe(0)
      // 授权状态原封不动，连接还活着。
      expect(service.status().grants).toHaveLength(1)
      expect(service.status().linkState).toBe('online')
      // 这是一次「篡改载荷」形态的安全事件，要留一行审计（工具名可信时才记）。
      const rows = handle.db.select().from(mcpOperationLog).all()
      expect(rows).toHaveLength(1)
      expect(rows[0].toolName).toBe('search_records')
      expect(rows[0].success).toBe(false)
      expect(rows[0].errorCode).toBe('PROTOCOL_VIOLATION')
    } finally {
      services.records.searchForMcp = original
    }
  })

  it('非 JSON 帧但能从原文提取 id → 也回 PROTOCOL_VIOLATION（不静默丢弃）', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1, grants: [GRANT_A] })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')

    // 故意截断 JSON：id 可读，但整段不是合法 JSON。
    gateway.sendText('{"v":1,"type":"req","id":"req-truncated","tool":"search_records","arguments":{"a":')
    const res = await gateway.waitForRes('req-truncated')
    expect(res.ok).toBe(false)
    expect((res.error as { code: string }).code).toBe('PROTOCOL_VIOLATION')
    // 回话而不是断连：Cloud 能立刻知道「帧坏了」，不用等到 deadline。
    expect(service.status().linkState).toBe('online')
    // 这条路径连 tool 都没解析出来（原文不可信），所以不写审计——
    // 宁可少一行，也不用不可信的工具名污染审计表。
    expect(handle.db.select().from(mcpOperationLog).all()).toHaveLength(0)
  })

  it('业务参数里恰好有 id 字段时，不会被当成投递 id（不误回话）', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1, grants: [GRANT_A] })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')

    // 这段文本的 type 不是 req（是 noise），且 id 在 arguments 之后。
    // 两重判据都要求它「看起来不是 req」→ 不回话，按无法识别处理。
    gateway.sendText('{"v":1,"type":"noise","arguments":{"id":"should-not-be-used"}}')
    // 等一小会儿，确认没有 res 发出。
    await new Promise((resolve) => setTimeout(resolve, 300))
    const res = gateway.received.filter((frame) => frame.type === 'res')
    expect(res).toHaveLength(0)
  })

  it('grant_update 带未知键 → ack applied=false，且不触发 Cloud 的 ack 超时', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1, grants: [GRANT_A] })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')
    // 先制造一条缓存，用来验证「被拒绝的 revoke 不会误清别人的缓存」。
    const cachedArgs = {}
    gateway.sendReq({
      id: 'req-cache',
      tool: 'search_records',
      args: cachedArgs,
      grantCtx: 'gc_a',
      requestHash: computeRequestHash({ v: 1, tool: 'search_records', arguments: cachedArgs })
    })
    await gateway.waitForRes('req-cache')
    expect(service.diagnose().cacheEntries).toBe(1)

    const before = service.status().grantEpoch

    gateway.send({
      v: 1,
      type: 'grant_update',
      ts: Date.now(),
      grant_epoch: 9,
      op: 'revoke',
      grant_ctx: 'gc_a',
      unexpected: 'boom'
    })

    const ack = await gateway.waitFor((frame) => frame.type === 'grant_update_ack')
    expect(ack.applied).toBe(false)
    expect(ack.reason).toBe('protocol_violation')
    expect(ack.grant_epoch).toBe(9)

    // 状态一点没变：epoch 不动、grant 还在。
    expect(service.status().grantEpoch).toBe(before)
    expect(service.status().grants).toHaveLength(1)
    // 而且**这个 grant 的缓存不能被清**：它宣称是 revoke，但我们拒绝了。
    // 若误清，下一次同 id 重投会重新执行一次（只读无害但属白做），
    // 更重要的是这说明「拒绝」与「执行」被混在了一起。
    expect(service.diagnose().cacheEntries).toBe(1)
  })

  it('hello_ok 形状非法 → close 4009（不是 4002）', async () => {
    // 让 Mock 回一个缺字段的 hello_ok。
    gateway = await startMockGateway({
      allowedTools: ALL_TOOLS,
      grantEpoch: 1,
      malformedHelloOk: true
    })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()

    await waitForDiagnosis(service, (d) => d.lastCloseCode === 4009, 5_000)
    expect(service.diagnose().lastCloseReason).toContain('shape invalid')
    expect(service.status().linkState).not.toBe('online')
  })
})

// MARK: - lastError 生命周期

/**
 * 造一个「立刻失败」的 socket 替身。
 *
 * 真实的连接失败在 Electron `net.WebSocket` 上表现为 `onerror` + `onclose(1006)`；
 * 这里复刻这个顺序，而不是只调 `onerror`——只调 `onerror` 会漏掉
 * `onClose → scheduleReconnect` 这条真正决定「还会不会重试」的路径，
 * 于是测出来的行为与真实断连不一致。
 */
function makeFailingSocket(reason: string): TestWebSocket {
  const socket: TestWebSocket = {
    readyState: 0,
    protocol: '',
    send: () => undefined,
    close: () => undefined,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null
  }
  queueMicrotask(() => {
    socket.onerror?.({})
    socket.readyState = 3
    socket.onclose?.({ code: 1006, reason, wasClean: false })
  })
  return socket
}

/** 前 `failCount` 次连接失败，之后委托给真实测试客户端。 */
function flakyFactory(failCount: number, reason: string): WebSocketFactory {
  let attempts = 0
  return (url, options) => {
    attempts += 1
    if (attempts <= failCount) return makeFailingSocket(reason)
    return testWebSocketFactory(url, options)
  }
}

describe('lastError 生命周期（R1 可观测性）', () => {
  it('onError 后 lastError 进入 RemoteStatus，并经 onChanged 广播给渲染进程', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)

    // 永远失败：错误必须**停在**状态里，不会被随后的成功握手清掉。
    const broadcast: Array<{ lastError: string | null; linkState: string }> = []
    service = makeService({
      webSocketFactory: () => makeFailingSocket('connection refused'),
      onChanged: (s) => {
        const status = s as { lastError: string | null; linkState: string }
        broadcast.push({ lastError: status.lastError, linkState: status.linkState })
      }
    })
    await service.start()

    const status = await waitForStatus(service, (s) => s.lastError !== null)
    // 这是 transport 的固定文案（link-client.ts 的 `events.onError('websocket error')`）。
    expect(status.lastError).toBe('websocket error')

    // 必须真的广播出去了：只写进主进程状态、不 publish 的话，设置页永远看不到。
    expect(broadcast.some((b) => b.lastError === 'websocket error')).toBe(true)

    // 错误不是只出现一瞬：退避期间仍然可读（用户正是在这个窗口里需要看到它）。
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(service.status().lastError).toBe('websocket error')
    expect(service.diagnose().lastError).toBe('websocket error')

    await service.stop()
  })

  it('先失败后成功：错误被保留，握手成功后被清空', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)

    service = makeService({ webSocketFactory: flakyFactory(1, 'flaky first attempt') })
    await service.start()

    // 1) 第一次连接失败 → 错误可见
    const failed = await waitForStatus(service, (s) => s.lastError !== null)
    expect(failed.lastError).toBe('websocket error')
    expect(failed.linkState).not.toBe('online')

    // 2) 退避（首档 500–1000ms）后重连成功 → 错误必须被 hello_ok 清掉
    const recovered = await waitForStatus(
      service,
      (s) => s.linkState === 'online' && s.lastError === null,
      8_000
    )
    expect(recovered.lastError).toBeNull()
    expect(recovered.linkState).toBe('online')

    // 诊断页同步（不是只有 status 清了、diagnosis 还留着旧值）
    expect(service.diagnose().lastError).toBeNull()

    await service.stop()
  })

  it('旧 socket 迟到的 onerror 不会覆盖新连接的状态', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)

    // 第一次失败、第二次成功；失败的 onerror 必须因代际不符被丢弃，
    // 否则它会把已经 online 的新连接状态盖成「有错」。
    service = makeService({ webSocketFactory: flakyFactory(1, 'stale socket') })
    await service.start()

    const online = await waitForStatus(
      service,
      (s) => s.linkState === 'online' && s.lastError === null,
      8_000
    )
    expect(online.linkState).toBe('online')

    // 再等一个退避窗口，确认没有迟到的错误把状态改回去。
    await new Promise((resolve) => setTimeout(resolve, 1_200))
    const settled = service.status()
    expect(settled.linkState).toBe('online')
    expect(settled.lastError).toBeNull()

    await service.stop()
  })

  it('buildStatus 把 link.lastError 原样带进 RemoteStatus（不加工、不截断）', () => {
    const link = createLinkState()
    link.lastError = 'websocket error'
    const status = buildStatus({
      pairingPhase: 'idle',
      stateProblem: "none",
      switchPersistProblem: "none",
      link,
      enabled: true,
      pauseReasons: [],
      deviceId: 'dev-1',
      boundUserId: USER,
      needsReauth: false,
      cloudOrigin: 'http://127.0.0.1:3000',
      verdict: { serviceable: true, reason: null },
      grants: [],
      grantEpoch: 0,
      audit: { consecutiveFailures: 0, totalFailures: 0, lastFailureAt: null }
    })
    expect(status.lastError).toBe('websocket error')

    link.lastError = null
    expect(
      buildStatus({
        pairingPhase: 'idle',
      stateProblem: "none",
      switchPersistProblem: "none",
        link,
        enabled: true,
        pauseReasons: [],
        deviceId: 'dev-1',
        boundUserId: USER,
        needsReauth: false,
        cloudOrigin: 'http://127.0.0.1:3000',
        verdict: { serviceable: true, reason: null },
        grants: [],
        grantEpoch: 0,
        audit: { consecutiveFailures: 0, totalFailures: 0, lastFailureAt: null }
      }).lastError
    ).toBeNull()
  })
})

// MARK: - cancel 帧（P1-4：v1 语义 = 状态零变化的知情通知）

describe('cancel 帧（P1-4）', () => {
  let logs: string[] = []

  async function bootstrap() {
    logs = []
    gateway = await startMockGateway({
      grants: [
        {
          grantCtx: 'gc_a',
          grantId: 'grt_a',
          clientId: 'chatgpt',
          clientName: 'ChatGPT',
          scopes: ['records:read', 'tags:read', 'coffee:read', 'canvas:read'],
          boundUserId: USER,
          epoch: 1
        }
      ],
      allowedTools: ALL_TOOLS,
      grantEpoch: 5
    })
    gatewayUrl = gateway!.url
    const seeded = await seedDevice()
    await enableSwitch(seeded.paths)
    service = makeService({ log: (line) => logs.push(line) })
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')
    return seeded
  }

  it('测试1：合法 req 完成后收到 cancel → 缓存条目数量与状态零变化', async () => {
    await bootstrap()
    gateway!.sendReq({
      id: 'req-c1',
      tool: 'list_beans',
      args: {},
      grantCtx: 'gc_a',
      requestHash: computeRequestHash({ v: 1, tool: 'list_beans', arguments: {} })
    })
    const first = await gateway!.waitForRes('req-c1')
    expect(first.ok).toBe(true)
    // done 结果已入缓存
    expect(service!.diagnose().cacheEntries).toBe(1)
    expect(service!.diagnose().inflight).toBe(0)

    gateway!.sendCancel('req-c1')
    // 先证明 cancel **已被处理**（稳定诊断事件），再断言状态零变化——
    // 否则「还没处理到」也会让缓存断言碰巧通过。
    await waitFor(() => logs.join('\n').includes('remote_cancel_ignored_sync_handler'))

    expect(service!.diagnose().cacheEntries).toBe(1)
    expect(service!.diagnose().inflight).toBe(0)
    expect(service!.status().grants).toHaveLength(1)
    expect(service!.status().linkState).toBe('online')
    expect(service!.diagnose().lastCloseCode).toBeNull()
  })

  it('测试2：cancel 后同 grant_ctx + delivery_id + request_hash 重投 → cached 回放，executeTool 不再执行', async () => {
    await bootstrap()
    let calls = 0
    // 必须带上 this 绑定：searchForMcp 是原型方法（内部用 this.db），
    // 裸调用会让 this 变 undefined，异常被执行器吞成 INTERNAL_ERROR。
    const original = services.records.searchForMcp.bind(services.records)
    services.records.searchForMcp = ((input) => {
      calls += 1
      return original(input)
    }) as typeof services.records.searchForMcp
    try {
      const args = {}
      const hash = computeRequestHash({ v: 1, tool: 'search_records', arguments: args })
      gateway!.sendReq({ id: 'req-c2', tool: 'search_records', args, grantCtx: 'gc_a', requestHash: hash })
      const first = await gateway!.waitForRes('req-c2')
      expect(first.ok).toBe(true)
      expect(calls).toBe(1)

      gateway!.sendCancel('req-c2')
      await waitFor(() => logs.join('\n').includes('remote_cancel_ignored_sync_handler'))

      gateway!.sendReq({ id: 'req-c2', tool: 'search_records', args, grantCtx: 'gc_a', requestHash: hash })
      await waitFor(() => gateway!.received.filter((f) => f.type === 'res' && f.id === 'req-c2').length >= 2)
      const results = gateway!.received.filter((f) => f.type === 'res' && f.id === 'req-c2')
      expect(results[1].ok).toBe(true)
      expect(results[1].meta).toMatchObject({ cached: true })
      // cancel 绝不能把 done 清掉——否则这次重投会重新执行（calls 变 2）。
      expect(calls).toBe(1)
    } finally {
      services.records.searchForMcp = original
    }
  })

  it('测试3：cancel 不使已有 done 结果失效——条目数不变、回放数据一致', async () => {
    await bootstrap()
    const args = {}
    const hash = computeRequestHash({ v: 1, tool: 'search_records', arguments: args })
    gateway!.sendReq({ id: 'req-c3', tool: 'search_records', args, grantCtx: 'gc_a', requestHash: hash })
    const first = await gateway!.waitForRes('req-c3')
    expect(first.ok).toBe(true)
    const originalData = first.data

    gateway!.sendCancel('req-c3')
    await waitFor(() => logs.join('\n').includes('remote_cancel_ignored_sync_handler'))

    // done 结果没有被删（条目数不变），也没有失效（回放数据逐字段一致）
    expect(service!.diagnose().cacheEntries).toBe(1)
    expect(service!.diagnose().inflight).toBe(0)

    gateway!.sendReq({ id: 'req-c3', tool: 'search_records', args, grantCtx: 'gc_a', requestHash: hash })
    await waitFor(() => gateway!.received.filter((f) => f.type === 'res' && f.id === 'req-c3').length >= 2)
    const results = gateway!.received.filter((f) => f.type === 'res' && f.id === 'req-c3')
    expect(results[1].meta).toMatchObject({ cached: true })
    expect(results[1].data).toEqual(originalData)
  })

  it('测试4：相同 delivery_id 但 request_hash 不同 → PROTOCOL_VIOLATION，不覆盖原缓存', async () => {
    await bootstrap()
    const argsA = {}
    const hashA = computeRequestHash({ v: 1, tool: 'search_records', arguments: argsA })
    gateway!.sendReq({ id: 'req-c4', tool: 'search_records', args: argsA, grantCtx: 'gc_a', requestHash: hashA })
    const first = await gateway!.waitForRes('req-c4')
    expect(first.ok).toBe(true)

    gateway!.sendCancel('req-c4')
    await waitFor(() => logs.join('\n').includes('remote_cancel_ignored_sync_handler'))

    // 换内容不换 id：缓存里是 hashA，这次带 hashB → 协议拒绝（ST-6）
    const argsB = { limit: 5 }
    const hashB = computeRequestHash({ v: 1, tool: 'search_records', arguments: argsB })
    gateway!.sendReq({ id: 'req-c4', tool: 'search_records', args: argsB, grantCtx: 'gc_a', requestHash: hashB })
    await waitFor(() => gateway!.received.filter((f) => f.type === 'res' && f.id === 'req-c4').length >= 2)
    const afterReject = gateway!.received.filter((f) => f.type === 'res' && f.id === 'req-c4')
    expect(afterReject[1].ok).toBe(false)
    expect((afterReject[1].error as { code: string }).code).toBe('PROTOCOL_VIOLATION')

    // 原缓存未被覆盖：换回原 hash 仍回放**原始**数据
    gateway!.sendReq({ id: 'req-c4', tool: 'search_records', args: argsA, grantCtx: 'gc_a', requestHash: hashA })
    await waitFor(() => gateway!.received.filter((f) => f.type === 'res' && f.id === 'req-c4').length >= 3)
    const all = gateway!.received.filter((f) => f.type === 'res' && f.id === 'req-c4')
    expect(all[2].meta).toMatchObject({ cached: true })
    expect(all[2].data).toEqual(first.data)
    expect(service!.diagnose().cacheEntries).toBe(1)
  })

  it('测试5：非法 cancel 帧不影响连接状态，后续 req 正常', async () => {
    await bootstrap()
    // 缺 id：strict schema 拒绝；id 类型错：同样拒绝。两者都不得扰动连接。
    gateway!.send({ v: 1, type: 'cancel', ts: Date.now() })
    gateway!.send({ v: 1, type: 'cancel', ts: Date.now(), id: 123 })
    await new Promise((resolve) => setTimeout(resolve, 300))

    expect(logs.join('\n')).toContain('malformed cancel ignored')
    expect(service!.status().linkState).toBe('online')
    expect(service!.diagnose().socketOpen).toBe(true)
    expect(service!.diagnose().lastCloseCode).toBeNull()

    gateway!.sendReq({
      id: 'req-c5',
      tool: 'list_beans',
      args: {},
      grantCtx: 'gc_a',
      requestHash: computeRequestHash({ v: 1, tool: 'list_beans', arguments: {} })
    })
    const res = await gateway!.waitForRes('req-c5')
    expect(res.ok).toBe(true)
  })
})

// MARK: - handleReq 顶层异常兜底（P2-1）

describe('handleReq 顶层异常兜底（P2-1）', () => {
  let logs: string[] = []

  async function bootstrap() {
    logs = []
    gateway = await startMockGateway({
      grants: [
        {
          grantCtx: 'gc_a',
          grantId: 'grt_a',
          clientId: 'chatgpt',
          clientName: 'ChatGPT',
          scopes: ['records:read', 'tags:read', 'coffee:read', 'canvas:read'],
          boundUserId: USER,
          epoch: 1
        }
      ],
      allowedTools: ALL_TOOLS,
      grantEpoch: 5
    })
    gatewayUrl = gateway!.url
    const seeded = await seedDevice()
    await enableSwitch(seeded.paths)
    service = makeService({ log: (line) => logs.push(line) })
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')
    return seeded
  }

  const hashOf = (tool: string, args: unknown) => computeRequestHash({ v: 1, tool, arguments: args })

  it('A. 请求处理期间发生异常 → 返回 INTERNAL_ERROR + 固定安全文案', async () => {
    await bootstrap()
    faultState.execute = true
    gateway!.sendReq({ id: 'req-f-a', tool: 'list_beans', args: {}, grantCtx: 'gc_a', requestHash: hashOf('list_beans', {}) })
    const res = await gateway!.waitForRes('req-f-a')
    expect(res.ok).toBe(false)
    expect((res.error as { code: string }).code).toBe('INTERNAL_ERROR')
    // 固定安全文案：与 remoteMessageFor 的 INTERNAL_ERROR 口径一致
    expect((res.error as { message: string }).message).toBe(
      'An unexpected error occurred while processing the request.'
    )
    expect((res.error as { retryable: boolean }).retryable).toBe(false)
    // 故障只注入一次（标志位自复位），后续请求恢复常态
    expect(faultState.execute).toBe(false)
  })

  it('B. 异常内容不出现在 res 帧与普通日志中', async () => {
    await bootstrap()
    faultState.execute = true
    gateway!.sendReq({ id: 'req-f-b', tool: 'list_beans', args: {}, grantCtx: 'gc_a', requestHash: hashOf('list_beans', {}) })
    const res = await gateway!.waitForRes('req-f-b')
    expect(res.ok).toBe(false)

    // 任何出站帧都不含异常文本
    expect(JSON.stringify(gateway!.received)).not.toContain(faultState.marker)
    // 普通日志也不含异常文本——但兜底事件本身必须可观测
    expect(logs.join('\n')).not.toContain(faultState.marker)
    expect(logs.join('\n')).toContain('replying INTERNAL_ERROR')
    expect(logs.join('\n')).not.toContain('SECRET_internal_fault')
  })

  it('C. 异常不会导致 WebSocket 连接被错误关闭', async () => {
    await bootstrap()
    faultState.execute = true
    gateway!.sendReq({ id: 'req-f-c', tool: 'list_beans', args: {}, grantCtx: 'gc_a', requestHash: hashOf('list_beans', {}) })
    const res = await gateway!.waitForRes('req-f-c')
    expect(res.ok).toBe(false)

    // 给足时间让任何迟到的 close 回调落地
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(service!.status().linkState).toBe('online')
    expect(service!.diagnose().socketOpen).toBe(true)
    expect(service!.diagnose().lastCloseCode).toBeNull()
    // 授权状态不受影响
    expect(service!.status().grants).toHaveLength(1)
  })

  it('D. 异常后后续正常 req 仍能执行', async () => {
    await bootstrap()
    faultState.execute = true
    gateway!.sendReq({ id: 'req-f-d1', tool: 'list_beans', args: {}, grantCtx: 'gc_a', requestHash: hashOf('list_beans', {}) })
    const faulted = await gateway!.waitForRes('req-f-d1')
    expect(faulted.ok).toBe(false)

    gateway!.sendReq({ id: 'req-f-d2', tool: 'list_beans', args: {}, grantCtx: 'gc_a', requestHash: hashOf('list_beans', {}) })
    const next = await gateway!.waitForRes('req-f-d2')
    expect(next.ok).toBe(true)
  })

  it('E. 缓存状态不损坏：未完成占位被收敛，同 delivery_id 重投可重新执行', async () => {
    await bootstrap()
    const args = {}
    const hash = hashOf('list_beans', args)
    // 异常发生在 beginInflight 之后（executeTool 抛出）
    faultState.execute = true
    gateway!.sendReq({ id: 'req-f-e', tool: 'list_beans', args, grantCtx: 'gc_a', requestHash: hash })
    const faulted = await gateway!.waitForRes('req-f-e')
    expect(faulted.ok).toBe(false)

    // 占位必须被清掉：不滞留（否则同 id 此后一直被当成「正在执行」而拒绝）
    expect(service!.diagnose().cacheEntries).toBe(0)
    expect(service!.diagnose().inflight).toBe(0)

    // 同 delivery_id 重投：收敛正确则重新执行；占位滞留则会 PROTOCOL_VIOLATION
    gateway!.sendReq({ id: 'req-f-e', tool: 'list_beans', args, grantCtx: 'gc_a', requestHash: hash })
    await waitFor(() => gateway!.received.filter((f) => f.type === 'res' && f.id === 'req-f-e').length >= 2)
    const results = gateway!.received.filter((f) => f.type === 'res' && f.id === 'req-f-e')
    expect(results[1].ok).toBe(true)
    expect(results[1].meta).toMatchObject({ cached: false })
    expect(service!.diagnose().cacheEntries).toBe(1)
    expect(service!.diagnose().inflight).toBe(0)
  })

  it('F. 异常兜底不产生未处理的 Promise rejection', async () => {
    await bootstrap()
    const rejections: unknown[] = []
    const onRejection = (reason: unknown): void => {
      rejections.push(reason)
    }
    process.on('unhandledRejection', onRejection)
    try {
      faultState.execute = true
      gateway!.sendReq({ id: 'req-f-f', tool: 'list_beans', args: {}, grantCtx: 'gc_a', requestHash: hashOf('list_beans', {}) })
      const res = await gateway!.waitForRes('req-f-f')
      expect(res.ok).toBe(false)
      // 给足事件循环轮次，让潜在的 rejection 有机会浮出
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(rejections).toEqual([])
    } finally {
      process.off('unhandledRejection', onRejection)
      faultState.execute = false
    }
  })

  it('G. 同一个 delivery_id 的异常兜底不丢既有 done 结果', async () => {
    await bootstrap()
    const args = {}
    const hash = hashOf('list_beans', args)
    // 1) 先成功一次 → done 入缓存
    gateway!.sendReq({ id: 'req-f-g', tool: 'list_beans', args, grantCtx: 'gc_a', requestHash: hash })
    const first = await gateway!.waitForRes('req-f-g')
    expect(first.ok).toBe(true)
    expect(service!.diagnose().cacheEntries).toBe(1)

    // 2) 同 delivery_id 的下一次投递在**查缓存之前**的准入链上抛异常
    //    （lookupGrant 是缓存查询前最后一个可注入的依赖边界）
    faultState.lookup = true
    gateway!.sendReq({ id: 'req-f-g', tool: 'list_beans', args, grantCtx: 'gc_a', requestHash: hash })
    await waitFor(() => gateway!.received.filter((f) => f.type === 'res' && f.id === 'req-f-g').length >= 2)
    const afterFault = gateway!.received.filter((f) => f.type === 'res' && f.id === 'req-f-g')
    expect(afterFault[1].ok).toBe(false)
    expect((afterFault[1].error as { code: string }).code).toBe('INTERNAL_ERROR')

    // 既有 done 结果没有被异常兜底清掉
    expect(service!.diagnose().cacheEntries).toBe(1)
    expect(service!.diagnose().inflight).toBe(0)

    // 3) 再投递 → 仍回放原结果（没被重新执行、没被覆盖）
    gateway!.sendReq({ id: 'req-f-g', tool: 'list_beans', args, grantCtx: 'gc_a', requestHash: hash })
    await waitFor(() => gateway!.received.filter((f) => f.type === 'res' && f.id === 'req-f-g').length >= 3)
    const all = gateway!.received.filter((f) => f.type === 'res' && f.id === 'req-f-g')
    expect(all[2].meta).toMatchObject({ cached: true })
    expect(all[2].data).toEqual(first.data)
    expect(service!.diagnose().cacheEntries).toBe(1)
  })
})

// MARK: - ResultCache TTL 生产接线（P1-5）

describe('ResultCache TTL 生产接线（P1-5）', () => {
  it('health 看门狗在正常连接期间触发 sweep：过期条目被清掉，连接与回放语义不受影响', async () => {
    gateway = await startMockGateway({
      grants: [
        {
          grantCtx: 'gc_a',
          grantId: 'grt_a',
          clientId: 'chatgpt',
          clientName: 'ChatGPT',
          scopes: ['records:read', 'tags:read', 'coffee:read', 'canvas:read'],
          boundUserId: USER,
          epoch: 1
        }
      ],
      allowedTools: ALL_TOOLS,
      grantEpoch: 5,
      heartbeatMs: 200,
      // 失联判定给足余量：拨快 monotonic 时钟会放大 staleMs，而这里要验证的
      // 是 sweep，不是心跳（看门狗节拍 = max(1s, min(heartbeatMs, 5s)) = 1s）。
      idleTimeoutMs: 600_000
    })
    gatewayUrl = gateway!.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')

    const args = {}
    const hash = computeRequestHash({ v: 1, tool: 'list_beans', arguments: args })
    gateway!.sendReq({ id: 'req-ttl', tool: 'list_beans', args, grantCtx: 'gc_a', requestHash: hash })
    const first = await gateway!.waitForRes('req-ttl')
    expect(first.ok).toBe(true)
    expect(service!.diagnose().cacheEntries).toBe(1)

    // 把 monotonic 时钟拨快超过 TTL：看门狗的下一拍 `cache.sweep(performance.now())`
    // 就是唯一可能的清除者（不断线、不撤 grant、不清缓存、不触上限）。
    // 等待窗口结束立刻还原，不影响其它用例的时间基准。
    const ownBefore = Object.getOwnPropertyDescriptor(performance, 'now')
    const realNow = performance.now.bind(performance)
    const perf = performance as { now: () => number }
    perf.now = () => realNow() + REMOTE_CACHE_TTL_MS + 5_000
    try {
      await waitFor(() => service!.diagnose().cacheEntries === 0, 5_000)
    } finally {
      if (ownBefore) Object.defineProperty(performance, 'now', ownBefore)
      else delete (performance as { now?: unknown }).now
    }

    // sweep 不伤害连接：状态机、心跳判定都还正常
    expect(service!.status().linkState).toBe('online')
    expect(service!.diagnose().socketOpen).toBe(true)
    expect(service!.diagnose().lastCloseCode).toBeNull()

    // TTL 清掉之后，同 delivery_id 重投会重新执行（回放不再依赖过期结果）
    gateway!.sendReq({ id: 'req-ttl', tool: 'list_beans', args, grantCtx: 'gc_a', requestHash: hash })
    await waitFor(() => gateway!.received.filter((f) => f.type === 'res' && f.id === 'req-ttl').length >= 2)
    const results = gateway!.received.filter((f) => f.type === 'res' && f.id === 'req-ttl')
    expect(results[1].ok).toBe(true)
    expect(results[1].meta).toMatchObject({ cached: false })
    expect(service!.diagnose().cacheEntries).toBe(1)
  })
})

/**
 * P2-B2B-5.5A：撤销契约的版本化确认。
 *
 * 这一组用例锁的是「未确认就不允许启用」——它是本轮唯一新增的**拒绝**路径，
 * 必须走真实 service（主进程判定），而不是渲染层的按钮状态。
 */
describe('撤销契约确认门禁（P2-B2B-5.5A）', () => {
  it('未确认时 enable() 被拒绝，且不落盘、不建连', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    // 刻意不写 writeContract：模拟「升级上来、还没读过新限制」的用户。
    const { writeRemoteState } = await import('../../src/main/remote/device-identity')
    writeRemoteState(paths, {
      version: 3,
      autoConnect: false,
      pauseReasons: [],
      cloudOrigin: gatewayUrl
    })
    service = makeService()
    await service.start()

    expect(service.writeContractState().accepted).toBe(false)
    const after = await service.enable()
    expect(after.enabled).toBe(false)
    expect(after.lastError).toContain('revocation disclosure')
    // 拒绝路径不改持久化：不能留下「开着但不连」的半开态
    expect(readRemoteState(paths).autoConnect).toBe(false)
    expect(gateway.connections).toBe(0)
  })

  it('确认后 enable() 成功并建连', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    service = makeService()
    await service.start()

    const ack = service.acceptWriteContract()
    expect(ack.accepted).toBe(true)
    expect(ack.acceptedVersion).toBe(ack.requiredVersion)
    expect(ack.userId).toBe(USER)
    // 确认已落盘：换一个实例（等价于重启）仍然成立
    expect(readRemoteState(paths).writeContract?.userId).toBe(USER)

    const after = await service.enable()
    expect(after.enabled).toBe(true)
    expect(readRemoteState(paths).autoConnect).toBe(true)
  })

  it('确认不跨账户继承：ack 属于别的账户时视为未确认', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice({ boundUserId: USER })
    const { writeRemoteState } = await import('../../src/main/remote/device-identity')
    writeRemoteState(paths, {
      version: 3,
      autoConnect: false,
      pauseReasons: [],
      cloudOrigin: gatewayUrl,
      writeContract: { version: 1, acceptedAtMs: Date.now(), userId: 'someone-else' }
    })
    service = makeService()
    await service.start()

    expect(service.writeContractState().accepted).toBe(false)
    expect((await service.enable()).enabled).toBe(false)
  })

  it('版本号不匹配即未确认（旧版本 / 更高版本都不认）', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    const { writeRemoteState } = await import('../../src/main/remote/device-identity')
    writeRemoteState(paths, {
      version: 3,
      autoConnect: false,
      pauseReasons: [],
      cloudOrigin: gatewayUrl,
      // 用「更高版本」而不是 0：0 会被 schema 判成损坏文件（positive()），
      // 那样测到的是另一条 fail-closed 路径，不是版本比较。
      writeContract: { version: 99, acceptedAtMs: Date.now(), userId: USER }
    })
    service = makeService()
    await service.start()

    const state = service.writeContractState()
    expect(state.accepted).toBe(false)
    expect(state.acceptedVersion).toBe(99)
    expect(state.requiredVersion).toBe(1)
  })

  it('撤回确认后：确认失效、远程访问暂停、enable() 再次被拒', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    service = makeService()
    await service.start()

    expect(service.acceptWriteContract().accepted).toBe(true)
    await service.enable()
    expect(service.status().enabled).toBe(true)

    const revoked = service.revokeWriteContract()
    expect(revoked.accepted).toBe(false)
    expect(revoked.acceptedVersion).toBeNull()
    // 撤回同时暂停：没有确认就不该继续出站
    expect(service.status().enabled).toBe(false)
    expect(service.status().pauseReasons).toContain('user')
    expect(readRemoteState(paths).writeContract).toBeNull()

    // 再点启用：被拒绝，直到重新确认
    const refused = await service.enable()
    expect(refused.enabled).toBe(false)
    expect(refused.lastError).toContain('revocation disclosure')

    expect(service.acceptWriteContract().accepted).toBe(true)
    expect((await service.enable()).enabled).toBe(true)
  })

  it('未登录时 acceptWriteContract() 不产生确认', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    await seedDevice()
    service = makeService()
    await service.start()

    currentUserId = null
    const ack = service.acceptWriteContract()
    expect(ack.accepted).toBe(false)
    expect(ack.acceptedVersion).toBeNull()
    currentUserId = USER
  })
})

/**
 * P2-B2B-5.6：Worker 与 Service 的**接线**验证。
 *
 * 仓储与 Worker 的单测证明「怎么发、怎么留」；这一条证明**真实的 service
 * 生命周期**确实会把遗留待办送出去——否则实现再正确，没接上也等于没有。
 */
describe('ACK Outbox 的启动/上线投递（P2-B2B-5.6）', () => {
  const countOutbox = (): number =>
    (handle.sqlite.prepare('select count(*) as n from mcp_ack_outbox').get() as { n: number }).n

  async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) {
        const rows = handle.sqlite.prepare('select * from mcp_ack_outbox').all()
        throw new Error(
          `timeout waiting for ACK delivery; rows=${JSON.stringify(rows)} completions=${gateway?.leaseCompletions.length ?? 'n/a'} link=${service?.status().linkState} err=${service?.status().lastError}`
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  it('启动时遗留的 ACK 会在上线后发送，并在成功后删除待办', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)

    // 模拟「上一次进程 COMMIT 成功、ACK 还没发就退出」：库里躺着一条待办。
    const { enqueueAckOutbox } = await import('../../src/main/database/repositories/ack-outbox')
    enqueueAckOutbox(handle.db, {
      leaseId: 'lease-left-behind',
      proposalId: '11111111-1111-4111-8111-111111111111',
      result: 'completed',
      operationStatus: 'executed'
    })
    expect(countOutbox()).toBe(1)

    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')

    await waitFor(() => gateway!.leaseCompletions.length === 1, 10_000)
    expect(gateway.leaseCompletions[0]).toMatchObject({
      leaseId: 'lease-left-behind',
      proposalId: '11111111-1111-4111-8111-111111111111',
      result: 'completed',
      operationStatus: 'executed'
    })
    // ACK 必须带设备凭据（走 Authorization 头，不进 URL）。
    expect(gateway.leaseCompletions[0]!.authorization).toBe(`Bearer ${MOCK_DEVICE_TOKEN}`)
    await waitFor(() => countOutbox() === 0)
  }, 20_000)

  it('Cloud 返回 500 时保留待办（不删、不重放业务）', async () => {
    gateway = await startMockGateway({
      allowedTools: ALL_TOOLS,
      grantEpoch: 1,
      leaseCompleteStatus: 500
    })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)

    const { enqueueAckOutbox } = await import('../../src/main/database/repositories/ack-outbox')
    enqueueAckOutbox(handle.db, {
      leaseId: 'lease-fails',
      proposalId: '22222222-2222-4222-8222-222222222222',
      result: 'completed',
      operationStatus: 'executed'
    })

    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')
    await waitFor(() => gateway!.leaseCompletions.length >= 1, 10_000)

    // 失败一次后仍然留着，且业务表没有任何变化（此处没有业务行可写）。
    const row = handle.sqlite
      .prepare('select attempts, last_http_status from mcp_ack_outbox where lease_id = ?')
      .get('lease-fails') as { attempts: number; last_http_status: number } | undefined
    expect(row).toBeDefined()
    expect(row!.last_http_status).toBe(500)
    expect(row!.attempts).toBeGreaterThanOrEqual(1)
    const records = (
      handle.sqlite.prepare('select count(*) as n from records').get() as { n: number }
    ).n
    expect(records).toBe(0)
  }, 20_000)
})

/**
 * P2-B2B-5.6.1：门禁与 ACK 投递的竞态。
 *
 * 每一条都断言**HTTP 调用次数**——这是唯一能证明「后续请求没有发出去」的证据，
 * 只看返回值或状态字段都会被「已经发出去但失败了」蒙混过去。
 */
describe('ACK Outbox 的身份门禁（P2-B2B-5.6.1）', () => {
  const countOutbox = (): number =>
    (handle.sqlite.prepare('select count(*) as n from mcp_ack_outbox').get() as { n: number }).n

  async function waitFor(predicate: () => boolean, timeoutMs = 8_000, label = 'condition'): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) {
        const rows = handle.sqlite.prepare('select lease_id, attempts from mcp_ack_outbox').all()
        throw new Error(
          `timeout waiting for ${label}; rows=${JSON.stringify(rows)} completions=${gateway?.leaseCompletions.length ?? 'n/a'} link=${service?.status().linkState}`
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  async function enqueueAck(leaseId: string, proposalId: string): Promise<void> {
    const { enqueueAckOutbox } = await import('../../src/main/database/repositories/ack-outbox')
    enqueueAckOutbox(handle.db, {
      leaseId,
      proposalId,
      result: 'completed',
      operationStatus: 'executed'
    })
  }

  it('A. 账户切换：第一条在途时进入 blocked，后续不再出站，Outbox 保留', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')

    await enqueueAck('lease-a1', '11111111-1111-4111-8111-111111111111')
    await enqueueAck('lease-a2', '22222222-2222-4222-8222-222222222222')
    gateway.holdLeaseCompletions()

    const draining = service.drainAckOutbox()
    await waitFor(() => gateway!.leaseCompletions.length === 1, 8_000, 'first ACK in flight')

    // 换账号：这是安全事件 → enterBlocked → stopAck（暂停 + abort）
    currentUserId = 'user-2'
    await service.reconcile()
    gateway.releaseLeaseCompletions()
    await draining

    // 关键断言：第二条**从未**发出
    expect(gateway.leaseCompletions).toHaveLength(1)
    expect(countOutbox()).toBe(2)
    expect(service.status().linkState).toBe('blocked')
    // 没有任何业务写入
    expect(
      (handle.sqlite.prepare('select count(*) as n from records').get() as { n: number }).n
    ).toBe(0)
  }, 30_000)

  it('B. 关闭远程访问：在途请求被中止，后续不发送；重新开启后继续', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')

    await enqueueAck('lease-b1', '33333333-3333-4333-8333-333333333333')
    await enqueueAck('lease-b2', '44444444-4444-4444-8444-444444444444')
    gateway.holdLeaseCompletions()

    const draining = service.drainAckOutbox()
    await waitFor(() => gateway!.leaseCompletions.length === 1, 8_000, 'first ACK in flight')
    await service.disable()
    gateway.releaseLeaseCompletions()
    await draining

    expect(gateway.leaseCompletions).toHaveLength(1)
    expect(countOutbox()).toBe(2)
    expect(service.status().enabled).toBe(false)

    // 重新开启：门禁恢复 → 上线后继续把两条发完
    await service.enable()
    await waitForStatus(service, (s) => s.linkState === 'online')
    await service.drainAckOutbox()
    await waitFor(() => countOutbox() === 0, 10_000, 'outbox drained after re-enable')
    expect(gateway.leaseCompletions.length).toBeGreaterThanOrEqual(3)
  }, 40_000)

  it('C. Cloud origin 不匹配：旧 deviceToken 不发往新 origin，待办保留', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    // 设备绑定的 origin 与当前配置不一致
    const { paths } = await seedDevice({ cloudOrigin: 'https://other.example' })
    await enableSwitch(paths)
    await enqueueAck('lease-c1', '55555555-5555-4555-8555-555555555555')

    service = makeService()
    await service.start()
    // 启动扫描在门禁失败时不会执行；显式再试一次也必须被拦住
    await service.drainAckOutbox()

    expect(service.status().linkState).toBe('blocked')
    expect(gateway.leaseCompletions).toHaveLength(0)
    expect(countOutbox()).toBe(1)
    expect(gateway.connections).toBe(0)
  }, 20_000)

  it('D. 凭据失效（401）：保留待办、30s 重试；进入安全态后不再出站', async () => {
    gateway = await startMockGateway({
      allowedTools: ALL_TOOLS,
      grantEpoch: 1,
      leaseCompleteStatus: 401
    })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    await enqueueAck('lease-d1', '66666666-6666-4666-8666-666666666666')

    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')
    await service.drainAckOutbox()
    await waitFor(() => gateway!.leaseCompletions.length === 1, 8_000, '401 ACK')

    const row = handle.sqlite
      .prepare('select attempts, last_http_status, next_attempt_at from mcp_ack_outbox where lease_id = ?')
      .get('lease-d1') as { attempts: number; last_http_status: number; next_attempt_at: number }
    expect(row.attempts).toBe(1)
    expect(row.last_http_status).toBe(401)
    // 401 不是成功：行仍在，且没有被永久失败
    expect(countOutbox()).toBe(1)

    // 进入安全态（换账户）后再 drain：不应再发
    currentUserId = 'user-2'
    await service.reconcile()
    await service.drainAckOutbox()
    expect(gateway.leaseCompletions).toHaveLength(1)
    expect(countOutbox()).toBe(1)
  }, 30_000)

  it('E. 同一批次三条：停止后剩余行不会被启动请求，恢复后由新实例处理', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService()
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')

    await enqueueAck('lease-e1', '77777777-7777-4777-8777-777777777777')
    await enqueueAck('lease-e2', '88888888-8888-4888-8888-888888888888')
    await enqueueAck('lease-e3', '99999999-9999-4999-8999-999999999999')
    gateway.holdLeaseCompletions()

    const draining = service.drainAckOutbox()
    await waitFor(() => gateway!.leaseCompletions.length === 1, 8_000, 'first of three')
    await service.disable()
    gateway.releaseLeaseCompletions()
    await draining

    expect(gateway.leaseCompletions).toHaveLength(1)
    expect(countOutbox()).toBe(3)

    await service.enable()
    await waitForStatus(service, (s) => s.linkState === 'online')
    await service.drainAckOutbox()
    await waitFor(() => countOutbox() === 0, 12_000, 'remaining drained')
  }, 45_000)

  it('F. 启动时门禁失败不发送；身份恢复并开启后自动补发并删除', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    // 开关最初是关的（未启用）→ 启动时门禁判 disabled
    await enqueueAck('lease-f1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')

    service = makeService()
    await service.start()
    await service.drainAckOutbox()
    expect(gateway.leaseCompletions).toHaveLength(0)
    expect(countOutbox()).toBe(1)

    // 用户开启（先确认撤销契约）→ 上线 → 自动投递
    expect(service.acceptWriteContract().accepted).toBe(true)
    await service.enable()
    await waitForStatus(service, (s) => s.linkState === 'online')
    await waitFor(() => countOutbox() === 0, 10_000, 'startup row delivered')
    expect(gateway.leaseCompletions).toHaveLength(1)
    expect(gateway.leaseCompletions[0]!.leaseId).toBe('lease-f1')
  }, 40_000)
})


/**
 * P2-B2B-5.6.2：五个生命周期入口的 ACK 停发验证。
 *
 * 5.6.1 覆盖的是「门禁失败」（换账户 / 关闭开关 / origin 不匹配 / 401）与
 * 「启动门禁」。本组补的是**身份或授权本身失效**的四条路径，加睡眠：
 * 登出、忘记设备、撤回撤销契约确认、系统睡眠。
 *
 * 判据一律是 **Mock Cloud 实际收到的 HTTP 请求数**。只看返回值或状态字段
 * 无法区分「没发」与「发了但失败」——那正是这一层要防的假阳性。
 */
describe('ACK Outbox 的生命周期入口（P2-B2B-5.6.2）', () => {
  const countOutbox = (): number =>
    (handle.sqlite.prepare('select count(*) as n from mcp_ack_outbox').get() as { n: number }).n

  /** 行级快照：`attempts` 与 `next_attempt_at` 是「暂停不得污染」的两个字段。 */
  const outboxSnapshot = (): Array<{ lease_id: string; attempts: number; next_attempt_at: number }> =>
    handle.sqlite
      .prepare('select lease_id, attempts, next_attempt_at from mcp_ack_outbox order by lease_id')
      .all() as Array<{ lease_id: string; attempts: number; next_attempt_at: number }>

  async function waitFor(predicate: () => boolean, timeoutMs = 8_000, label = 'condition'): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) {
        const rows = handle.sqlite
          .prepare('select lease_id, attempts, next_attempt_at from mcp_ack_outbox')
          .all()
        throw new Error(
          `timeout waiting for ${label}; rows=${JSON.stringify(rows)} completions=${gateway?.leaseCompletions.length ?? 'n/a'} link=${service?.status().linkState} err=${service?.status().lastError}`
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  async function enqueueAck(leaseId: string, proposalId: string): Promise<void> {
    const { enqueueAckOutbox } = await import('../../src/main/database/repositories/ack-outbox')
    enqueueAckOutbox(handle.db, {
      leaseId,
      proposalId,
      result: 'completed',
      operationStatus: 'executed'
    })
  }

  /** 起一个已上线、可出站的服务，并收集它的调试日志（用来确认是哪条路径停的）。 */
  async function bootOnline(): Promise<string[]> {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    const lines: string[] = []
    service = makeService({ log: (line) => lines.push(line) })
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online')
    return lines
  }

  /**
   * 两条待发 ACK，第一条已经抵达 Mock Cloud 并**保持等待**（响应被扣留）。
   *
   * 用 `holdLeaseCompletions()` 而不是网络层挂起：请求必须真的到达服务端，
   * 「本地 aborted」才有意义——否则测的只是「请求没发出去」。
   */
  async function armTwoInFlight(
    ids: [string, string]
  ): Promise<{ draining: Promise<void>; before: Array<{ lease_id: string; attempts: number; next_attempt_at: number }> }> {
    await enqueueAck(ids[0], '11111111-1111-4111-8111-111111111111')
    await enqueueAck(ids[1], '22222222-2222-4222-8222-222222222222')
    const before = outboxSnapshot()
    gateway!.holdLeaseCompletions()
    const draining = service!.drainAckOutbox()
    await waitFor(() => gateway!.leaseCompletions.length === 1, 8_000, 'first ACK in flight')
    return { draining, before }
  }

  it('A. prepareForSignOut：入口即停，第二条不启动，Outbox 与退避原样', async () => {
    const lines = await bootOnline()
    const { draining, before } = await armTwoInFlight(['lease-signout-1', 'lease-signout-2'])

    // 不 release 也不影响：abort 之后本地不再等待响应。
    await service!.prepareForSignOut()
    gateway!.releaseLeaseCompletions()
    await draining

    expect(gateway!.leaseCompletions).toHaveLength(1)
    expect(countOutbox()).toBe(2)
    expect(outboxSnapshot()).toEqual(before)
    expect(lines.some((line) => line.includes('stopped (sign_out_pending, release=explicit)'))).toBe(true)
    expect(service!.status().enabled).toBe(false)

    // 登出后：任何 drain 都不得把剩余两条发出去。
    currentUserId = null
    await service!.reconcile()
    await service!.drainAckOutbox()
    expect(gateway!.leaseCompletions).toHaveLength(1)
    expect(outboxSnapshot()).toEqual(before)
  }, 40_000)

  it('B. reconcile 未登录：立即停 ACK，第二条不启动，数据不变', async () => {
    const lines = await bootOnline()
    const { draining, before } = await armTwoInFlight(['lease-logout-1', 'lease-logout-2'])

    currentUserId = null
    await service!.reconcile()
    gateway!.releaseLeaseCompletions()
    await draining

    expect(gateway!.leaseCompletions).toHaveLength(1)
    expect(countOutbox()).toBe(2)
    expect(outboxSnapshot()).toEqual(before)
    expect(lines.some((line) => line.includes('stopped (signed_out, release=explicit)'))).toBe(true)
    // 未登录分支即使 link 已是 idle 也必须停（这里是 online，走的是同一条停法）。
    expect(service!.status().linkState).toBe('idle')

    await service!.drainAckOutbox()
    expect(gateway!.leaseCompletions).toHaveLength(1)
  }, 40_000)

  it('C. forget：改凭据之前停，旧 token 不再出站，Outbox 保留', async () => {
    const lines = await bootOnline()
    const { draining, before } = await armTwoInFlight(['lease-forget-1', 'lease-forget-2'])

    await service!.forget()
    gateway!.releaseLeaseCompletions()
    await draining

    expect(gateway!.leaseCompletions).toHaveLength(1)
    expect(countOutbox()).toBe(2)
    expect(outboxSnapshot()).toEqual(before)
    expect(lines.some((line) => line.includes('stopped (forgotten, release=handshake)'))).toBe(true)
    // 设备凭据确实被清掉了：旧 token 已不在本机。
    expect(existsSync(deviceStorePaths(dir).devicePath)).toBe(false)

    await service!.drainAckOutbox()
    expect(gateway!.leaseCompletions).toHaveLength(1)
    expect(outboxSnapshot()).toEqual(before)
  }, 40_000)

  it('D. revokeWriteContract：撤回确认即停，退避不变，不能靠 drain 自愈', async () => {
    const lines = await bootOnline()
    const { draining, before } = await armTwoInFlight(['lease-revoke-1', 'lease-revoke-2'])

    service!.revokeWriteContract()
    gateway!.releaseLeaseCompletions()
    await draining

    expect(gateway!.leaseCompletions).toHaveLength(1)
    expect(countOutbox()).toBe(2)
    expect(outboxSnapshot()).toEqual(before)
    expect(lines.some((line) => line.includes('stopped (contract_revoked, release=explicit)'))).toBe(true)
    expect(service!.writeContractState().accepted).toBe(false)

    await service!.drainAckOutbox()
    expect(gateway!.leaseCompletions).toHaveLength(1)
  }, 40_000)

  it('E. suspend / resume：睡眠停发，唤醒必须重新握手才恢复', async () => {
    const lines = await bootOnline()
    const { draining, before } = await armTwoInFlight(['lease-sleep-1', 'lease-sleep-2'])

    service!.suspend()
    gateway!.releaseLeaseCompletions()
    await draining

    expect(gateway!.leaseCompletions).toHaveLength(1)
    expect(outboxSnapshot()).toEqual(before)
    expect(lines.some((line) => line.includes('stopped (suspended, release=handshake)'))).toBe(true)

    // 睡眠期间手动 drain：授权仍握在 `suspended` 上，一条都不发。
    await service!.drainAckOutbox()
    expect(lines.some((line) => line.includes('drain skipped: held by suspended'))).toBe(true)
    expect(gateway!.leaseCompletions).toHaveLength(1)

    // 唤醒时身份门禁失败：pause 原因被更新为 `no_user`，drain 依旧无效。
    currentUserId = null
    await service!.resume()
    await service!.drainAckOutbox()
    expect(gateway!.leaseCompletions).toHaveLength(1)
    expect(outboxSnapshot()).toEqual(before)
    expect(lines.some((line) => line.includes('no_user(handshake)'))).toBe(true)

    // 身份恢复 → 重新连接 → 收到 hello_ok 之后才恢复 ACK 并补发。
    currentUserId = USER
    await service!.resume()
    await waitForStatus(service!, (s) => s.linkState === 'online')
    await waitFor(() => countOutbox() === 0, 12_000, 'outbox drained after wake')
    // 共 3 次：`sleep-1` 被中止的那一次（Cloud 收到了、本地没收到响应）+ 恢复后
    // 重发的 `sleep-1` + `sleep-2`。这正是「abort 不能撤回已抵达 Cloud 的请求，
    // 重发靠 Cloud 的 completion 幂等兜底」的实证——不是重复投递缺陷。
    expect(gateway!.leaseCompletions.map((item) => item.leaseId)).toEqual([
      'lease-sleep-1',
      'lease-sleep-1',
      'lease-sleep-2'
    ])
    expect(countOutbox()).toBe(0)
  }, 60_000)

  it('F1. no_user：未登录启动，零出站，Outbox 与退避不变', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    await enqueueAck('lease-nouser-1', '33333333-3333-4333-8333-333333333333')
    const before = outboxSnapshot()
    const lines: string[] = []
    currentUserId = null
    service = makeService({ log: (line) => lines.push(line) })

    await service.start()
    await service.drainAckOutbox()

    expect(gateway.connections).toBe(0)
    expect(gateway.leaseCompletions).toHaveLength(0)
    expect(outboxSnapshot()).toEqual(before)
    expect(lines.some((line) => line.includes('stopped (no_user, release=handshake)'))).toBe(true)
  }, 30_000)

  it('F2. no_credentials：未配对，零出站，Outbox 与退避不变', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    // 刻意不 seedDevice：本机没有任何设备凭据。
    await enableSwitch(deviceStorePaths(dir))
    await enqueueAck('lease-nocred-1', '44444444-4444-4444-8444-444444444444')
    const before = outboxSnapshot()
    const lines: string[] = []
    service = makeService({ log: (line) => lines.push(line) })

    await service.start()
    await service.drainAckOutbox()

    expect(gateway.connections).toBe(0)
    expect(gateway.leaseCompletions).toHaveLength(0)
    expect(outboxSnapshot()).toEqual(before)
    expect(lines.some((line) => line.includes('stopped (no_credentials, release=handshake)'))).toBe(true)
    expect(service.status().linkState).toBe('idle')
  }, 30_000)
})

/**
 * P2-B2B-5.6.3：ACK 暂停权限。
 *
 * 5.6.2 把「谁停的」记进了日志，但**没有把暂停本身变成有权限的状态**：
 * `drainAckOutbox()` 当时写着 `if (canConnect().ok) resumeAck()`，于是一次
 * 普通 IPC 调用就能把「登出进行中」重新打开——只要此刻身份门禁恰好还通。
 *
 * 本组证明三件事：drain 不再有任何恢复权限；`prepareForSignOut()` 的
 * `await rotation.promise` 窗口是真的（用扣留 `/rotate` 响应造出来）；只有
 * 重新握手才能恢复，且只对 `release === 'handshake'` 的暂停生效。
 */
describe('ACK 暂停权限（P2-B2B-5.6.3）', () => {
  const countOutbox = (): number =>
    (handle.sqlite.prepare('select count(*) as n from mcp_ack_outbox').get() as { n: number }).n

  const outboxSnapshot = (): Array<{ lease_id: string; attempts: number; next_attempt_at: number }> =>
    handle.sqlite
      .prepare('select lease_id, attempts, next_attempt_at from mcp_ack_outbox order by lease_id')
      .all() as Array<{ lease_id: string; attempts: number; next_attempt_at: number }>

  async function waitFor(predicate: () => boolean, timeoutMs = 8_000, label = 'condition'): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) {
        const rows = handle.sqlite
          .prepare('select lease_id, attempts, next_attempt_at from mcp_ack_outbox')
          .all()
        throw new Error(
          `timeout waiting for ${label}; rows=${JSON.stringify(rows)} completions=${gateway?.leaseCompletions.length ?? 'n/a'} rotations=${gateway?.rotations.length ?? 'n/a'} link=${service?.status().linkState} err=${service?.status().lastError}`
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  async function enqueueAck(leaseId: string, proposalId: string): Promise<void> {
    const { enqueueAckOutbox } = await import('../../src/main/database/repositories/ack-outbox')
    enqueueAckOutbox(handle.db, { leaseId, proposalId, result: 'completed', operationStatus: 'executed' })
  }

  /** 真实 HTTP registrar：轮换请求会真的打到 Mock Gateway（否则没有 await 窗口）。 */
  const realRegistrar = (): DeviceRegistrarFactory => () =>
    createHttpDeviceRegistrar({ origin: gatewayUrl, userAccessToken: 'test-user-token' })

  it('A. prepareForSignOut 等 Rotation 时，反复手动 drain 都不能恢复', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    // 凭据已过期 ⇒ 首次握手成功后 rotationDue() 为真，会真的发一次 /rotate。
    const { paths } = await seedDevice({ tokenExpiresAt: Date.now() - 1 })
    await enableSwitch(paths)
    gateway.holdRotations()

    const lines: string[] = []
    service = makeService({ registrar: realRegistrar(), log: (line) => lines.push(line) })
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online', 8_000)
    // 轮换请求已抵达服务端但响应被扣留 ⇒ rotation.promise 挂着。
    await waitFor(() => gateway!.rotations.length === 1, 8_000, 'rotation request in flight')

    await enqueueAck('lease-pa-1', '11111111-1111-4111-8111-111111111111')
    await enqueueAck('lease-pa-2', '22222222-2222-4222-8222-222222222222')
    const before = outboxSnapshot()
    gateway.holdLeaseCompletions()
    const draining = service.drainAckOutbox()
    await waitFor(() => gateway!.leaseCompletions.length === 1, 8_000, 'first ACK in flight')

    // 登出：入口同步登记 sign_out_pending，然后卡在 await rotation.promise。
    const signingOut = service.prepareForSignOut()
    expect(lines.some((l) => l.includes('stopped (sign_out_pending, release=explicit)'))).toBe(true)

    // 轮换尚未落定的这段时间里，反复 drain 三次。
    await service.drainAckOutbox()
    await service.drainAckOutbox()
    await service.drainAckOutbox()
    expect(lines.filter((l) => l.includes('drain skipped: held by sign_out_pending')).length).toBe(3)
    // 关键：HTTP 次数仍是 1——第二条从没发出，被 abort 的那条也没重发。
    expect(gateway.leaseCompletions).toHaveLength(1)

    gateway.releaseLeaseCompletions()
    await draining
    expect(gateway.leaseCompletions).toHaveLength(1)
    expect(countOutbox()).toBe(2)
    expect(outboxSnapshot()).toEqual(before)

    // 放行轮换：它会用新凭据自己重连并握手，这次 hello_ok 不得解除登出暂停。
    gateway.releaseRotations()
    await signingOut
    expect(lines.some((l) => l.includes('stopped (signed_out, release=explicit)'))).toBe(true)

    await service.drainAckOutbox()
    expect(gateway.leaseCompletions).toHaveLength(1)
    expect(outboxSnapshot()).toEqual(before)
  }, 60_000)

  it('B. session transition 期间的 hello_ok 不能解除登出暂停', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice({ tokenExpiresAt: Date.now() - 1 })
    await enableSwitch(paths)
    gateway.holdRotations()

    const lines: string[] = []
    service = makeService({ registrar: realRegistrar(), log: (line) => lines.push(line) })
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online', 8_000)
    await waitFor(() => gateway!.rotations.length === 1, 8_000, 'rotation in flight')

    await enqueueAck('lease-hs-1', '33333333-3333-4333-8333-333333333333')
    await enqueueAck('lease-hs-2', '44444444-4444-4444-8444-444444444444')
    const before = outboxSnapshot()
    gateway.holdLeaseCompletions()
    const draining = service.drainAckOutbox()
    await waitFor(() => gateway!.leaseCompletions.length === 1, 8_000, 'first ACK in flight')

    // 登出进入 session transition：stopAck 同步生效，随后卡在 await rotation.promise。
    const signingOut = service.prepareForSignOut()
    expect(lines.some((l) => l.includes('stopped (sign_out_pending, release=explicit)'))).toBe(true)

    // 强制断连 → 客户端走 handleClose → scheduleReconnect → connect → 新握手 → hello_ok。
    // 这条 hello_ok 是在「session transition 尚未完成」时到达的**有效**握手。
    const connectionsBefore = gateway.connections
    gateway.dropLiveConnections()
    await waitFor(() => gateway!.connections > connectionsBefore, 15_000, 'reconnect after drop')
    await waitFor(
      () => lines.some((l) => l.includes('handshake kept the worker paused; holds=sign_out_pending(explicit)')),
      15_000,
      'handshake rejected by explicit hold'
    )

    // 握手确实发生了，却没带来任何出站。
    expect(gateway.leaseCompletions).toHaveLength(1)
    expect(countOutbox()).toBe(2)
    expect(outboxSnapshot()).toEqual(before)

    gateway.releaseLeaseCompletions()
    await draining
    gateway.releaseRotations()
    await signingOut

    await service.drainAckOutbox()
    expect(gateway.leaseCompletions).toHaveLength(1)
    expect(outboxSnapshot()).toEqual(before)
  }, 60_000)

  /**
   * C 组：八种暂停逐个验证「手动 drain 不能恢复」。
   *
   * 每一条都断言三件事：HTTP 次数为 0、行级快照完全不变、日志里确实记着
   * 对应原因。只断言「没发送」是不够的——那无法区分「被授权层拦住」和
   * 「碰巧网络失败」。
   */
  const expectHeld = async (before: ReturnType<typeof outboxSnapshot>): Promise<void> => {
    for (let i = 0; i < 3; i += 1) await service!.drainAckOutbox()
    expect(gateway!.leaseCompletions).toHaveLength(0)
    expect(outboxSnapshot()).toEqual(before)
  }

  it('C-1 disabled：drain 不能解除', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    const lines: string[] = []
    service = makeService({ log: (line) => lines.push(line) })
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online', 8_000)
    await enqueueAck('lease-c1', '11111111-1111-4111-8111-111111111111')
    const before = outboxSnapshot()
    await service.disable()
    await expectHeld(before)
    expect(lines.some((l) => l.includes('drain skipped: held by gate_disabled'))).toBe(true)
  }, 30_000)

  it('C-2 blocked（换账号）：drain 不能解除', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    const lines: string[] = []
    service = makeService({ log: (line) => lines.push(line) })
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online', 8_000)
    await enqueueAck('lease-c2', '22222222-2222-4222-8222-222222222222')
    const before = outboxSnapshot()
    currentUserId = 'user-2'
    await service.reconcile()
    await expectHeld(before)
    expect(lines.some((l) => l.includes('drain skipped: held by blocked'))).toBe(true)
    expect(service.status().linkState).toBe('blocked')
  }, 30_000)

  it('C-3 no_user：drain 不能解除', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    await enqueueAck('lease-c3', '33333333-3333-4333-8333-333333333333')
    const before = outboxSnapshot()
    const lines: string[] = []
    currentUserId = null
    service = makeService({ log: (line) => lines.push(line) })
    await service.start()
    await expectHeld(before)
    expect(lines.some((l) => l.includes('no_user(handshake)'))).toBe(true)
  }, 30_000)

  it('C-4 no_credentials：drain 不能解除', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    // 未配对：本机没有 device.json。
    await enableSwitch(deviceStorePaths(dir))
    await enqueueAck('lease-c4', '44444444-4444-4444-8444-444444444444')
    const before = outboxSnapshot()
    const lines: string[] = []
    service = makeService({ log: (line) => lines.push(line) })
    await service.start()
    await expectHeld(before)
    expect(lines.some((l) => l.includes('drain skipped: held by no_credentials'))).toBe(true)
  }, 30_000)

  it('C-5 origin_mismatch：drain 不能解除', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice({ cloudOrigin: 'https://other.example' })
    await enableSwitch(paths)
    await enqueueAck('lease-c5', '55555555-5555-4555-8555-555555555555')
    const before = outboxSnapshot()
    const lines: string[] = []
    service = makeService({ log: (line) => lines.push(line) })
    await service.start()
    await expectHeld(before)
    // origin 不符的两条路径：`start()` 先把它判成 blocked（needsReauth），
    // `connect()` 里的 origin_mismatch 分支因此在本场景走不到。这里断言
    // 「确实识别出了 origin 不符」+「drain 被拦」，而不是假装覆盖了那条分支。
    expect(lines.some((l) => l.includes('saved device belongs to another cloud origin'))).toBe(true)
    expect(lines.some((l) => l.includes('drain skipped: held by blocked'))).toBe(true)
  }, 30_000)

  it('C-6 suspended：drain 不能解除', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    const lines: string[] = []
    service = makeService({ log: (line) => lines.push(line) })
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online', 8_000)
    await enqueueAck('lease-c6', '66666666-6666-4666-8666-666666666666')
    const before = outboxSnapshot()
    service.suspend()
    await expectHeld(before)
    expect(lines.some((l) => l.includes('drain skipped: held by suspended'))).toBe(true)
  }, 30_000)

  it('C-7 sign_out_pending：drain 不能解除', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    const lines: string[] = []
    service = makeService({ log: (line) => lines.push(line) })
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online', 8_000)
    await enqueueAck('lease-c7', '77777777-7777-4777-8777-777777777777')
    const before = outboxSnapshot()
    await service.prepareForSignOut()
    await expectHeld(before)
    expect(lines.some((l) => l.includes('drain skipped: held by signed_out'))).toBe(true)
  }, 30_000)

  it('C-8 contract_revoked：drain 不能解除', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    const lines: string[] = []
    service = makeService({ log: (line) => lines.push(line) })
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online', 8_000)
    await enqueueAck('lease-c8', '88888888-8888-4888-8888-888888888888')
    const before = outboxSnapshot()
    service.revokeWriteContract()
    await expectHeld(before)
    expect(lines.some((l) => l.includes('drain skipped: held by contract_revoked'))).toBe(true)
  }, 30_000)

  it('D. 正常恢复不受影响：同账号登录 → 重新启用 → 握手后补齐', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService({ log: () => undefined })
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online', 8_000)

    await enqueueAck('lease-d1', '99999999-9999-4999-8999-999999999999')
    await enqueueAck('lease-d2', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')

    // 登出 → 暂停
    currentUserId = null
    await service.reconcile()
    await service.drainAckOutbox()
    expect(gateway.leaseCompletions).toHaveLength(0)
    expect(countOutbox()).toBe(2)

    // 同账号重新登录 → reconcile 解除 session + 释放 signed_out → 重新握手
    currentUserId = USER
    await service.reconcile()
    await waitForStatus(service, (s) => s.linkState === 'online', 10_000)
    await waitFor(() => countOutbox() === 0, 12_000, 'outbox drained after re-login')
    expect(gateway.leaseCompletions).toHaveLength(2)
  }, 45_000)

  it('E. 新进程不继承旧暂停：重启后正常启动并补发', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)

    const first = makeService({ log: () => undefined })
    service = first
    await first.start()
    await waitForStatus(first, (s) => s.linkState === 'online', 8_000)
    await enqueueAck('lease-e1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
    // 睡眠暂停（不写 state.json）后停机：模拟「合盖时退出」
    first.suspend()
    await first.stop()

    // 新进程：同一个 userData 目录、同一台设备、同一个 gateway
    const second = makeService({ log: () => undefined })
    service = second
    await second.start()
    await waitForStatus(second, (s) => s.linkState === 'online', 10_000)
    await waitFor(() => countOutbox() === 0, 12_000, 'outbox drained by the new process')
    expect(gateway.leaseCompletions).toHaveLength(1)
    expect(gateway.leaseCompletions[0]!.leaseId).toBe('lease-e1')
  }, 45_000)

})


/**
 * P2-B2B-5.6.4：多暂停原因并存。
 *
 * 5.6.3 只存一个 `ackHold`。后到的暂停会覆盖前一个的 **reason**，`release`
 * 却还是 explicit——于是所有权丢了：`contract_revoked` 被别的原因覆盖之后，
 * `releaseAckHold('contract_revoked')` 永远匹配不上，用户重新确认契约也解不开。
 *
 * 这一组证明：原因可叠加、可独立解除、互不覆盖；解除一个不等于解除其他。
 */
describe('ACK 多原因暂停（P2-B2B-5.6.4）', () => {
  const countOutbox = (): number =>
    (handle.sqlite.prepare('select count(*) as n from mcp_ack_outbox').get() as { n: number }).n

  const outboxSnapshot = (): Array<{ lease_id: string; attempts: number; next_attempt_at: number }> =>
    handle.sqlite
      .prepare('select lease_id, attempts, next_attempt_at from mcp_ack_outbox order by lease_id')
      .all() as Array<{ lease_id: string; attempts: number; next_attempt_at: number }>

  /** 当前 hold 集合，按 reason 排序，形如 `contract_revoked:explicit`。 */
  const holds = (): string[] =>
    service!
      .diagnose()
      .ackHolds.map((hold) => `${hold.reason}:${hold.release}`)
      .sort()

  async function waitFor(predicate: () => boolean, timeoutMs = 8_000, label = 'condition'): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) {
        const rows = handle.sqlite
          .prepare('select lease_id, attempts, next_attempt_at from mcp_ack_outbox')
          .all()
        throw new Error(
          `timeout waiting for ${label}; rows=${JSON.stringify(rows)} completions=${gateway?.leaseCompletions.length ?? 'n/a'} rotations=${gateway?.rotations.length ?? 'n/a'} holds=${service?.diagnose().ackHolds.map((h) => h.reason).join('+')} link=${service?.status().linkState}`
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  async function enqueueAck(leaseId: string, proposalId: string): Promise<void> {
    const { enqueueAckOutbox } = await import('../../src/main/database/repositories/ack-outbox')
    enqueueAckOutbox(handle.db, { leaseId, proposalId, result: 'completed', operationStatus: 'executed' })
  }

  const realRegistrar = (): DeviceRegistrarFactory => () =>
    createHttpDeviceRegistrar({ origin: gatewayUrl, userAccessToken: 'test-user-token' })

  async function bootOnline(): Promise<void> {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    service = makeService({ log: () => undefined })
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online', 8_000)
  }

  it('A. contract_revoked + 门禁关闭：解除前者不得带走后者', async () => {
    await bootOnline()
    await enqueueAck('lease-mh-a1', '11111111-1111-4111-8111-111111111111')
    await enqueueAck('lease-mh-a2', '22222222-2222-4222-8222-222222222222')
    const before = outboxSnapshot()

    service!.revokeWriteContract()
    expect(holds()).toEqual(['contract_revoked:explicit'])

    // 撤回确认同时加了 `user` 暂停 ⇒ 这次 reconcile 会判 disabled 且 link 仍 online。
    // 门禁失败与「撤回确认」是两个事实，各记一条。
    await service!.reconcile()
    expect(holds()).toEqual(['contract_revoked:explicit', 'gate_disabled:handshake'])

    // 只解除契约：门禁那条必须还在，drain 仍被拦住。
    expect(service!.acceptWriteContract().accepted).toBe(true)
    expect(holds()).toEqual(['gate_disabled:handshake'])
    await service!.drainAckOutbox()
    expect(gateway!.leaseCompletions).toHaveLength(0)
    expect(outboxSnapshot()).toEqual(before)

    // 修好门禁 → 握手 → 此时才恢复。
    await service!.enable()
    await waitForStatus(service!, (s) => s.linkState === 'online', 10_000)
    await waitFor(() => holds().length === 0, 8_000, 'all holds cleared')
    await waitFor(() => countOutbox() === 0, 12_000, 'outbox drained after gate fixed')
    expect(gateway!.leaseCompletions).toHaveLength(2)
  }, 45_000)

  it('B. signed_out + contract_revoked：依次解除，各自独立', async () => {
    await bootOnline()
    await enqueueAck('lease-mh-b1', '33333333-3333-4333-8333-333333333333')
    const before = outboxSnapshot()

    service!.revokeWriteContract()
    await service!.prepareForSignOut()
    expect(holds()).toEqual(['contract_revoked:explicit', 'signed_out:explicit'])

    // 同账号登录：只解 signed_out。此时 gate 仍 disabled（`user` 暂停还在）且
    // link 已是 idle，所以补记一条 reconcile_gate——同样是真实原因，不是残留。
    currentUserId = USER
    await service!.reconcile()
    expect(holds()).toEqual(['contract_revoked:explicit', 'gate_disabled:handshake'])
    await service!.drainAckOutbox()
    expect(gateway!.leaseCompletions).toHaveLength(0)
    expect(outboxSnapshot()).toEqual(before)

    // 重新确认契约 → 只剩门禁那条；仍不能发。
    expect(service!.acceptWriteContract().accepted).toBe(true)
    expect(holds()).toEqual(['gate_disabled:handshake'])
    await service!.drainAckOutbox()
    expect(gateway!.leaseCompletions).toHaveLength(0)

    // enable → 握手 → 清 gate hold → 恢复。
    await service!.enable()
    await waitForStatus(service!, (s) => s.linkState === 'online', 10_000)
    await waitFor(() => countOutbox() === 0, 12_000, 'outbox drained after re-login and re-accept')
    expect(holds()).toEqual([])
    expect(gateway!.leaseCompletions).toHaveLength(1)
  }, 45_000)

  it('C. explicit 与 handshake 并存：握手只清 handshake', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice({ tokenExpiresAt: Date.now() - 1 })
    await enableSwitch(paths)
    gateway.holdRotations()

    service = makeService({ registrar: realRegistrar(), log: () => undefined })
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online', 8_000)
    await waitFor(() => gateway!.rotations.length === 1, 8_000, 'rotation in flight')

    await enqueueAck('lease-mh-c1', '44444444-4444-4444-8444-444444444444')
    const before = outboxSnapshot()

    const signingOut = service.prepareForSignOut()
    expect(holds()).toEqual(['sign_out_pending:explicit'])

    // 叠加一个 handshake hold：用户关闭远程访问。
    await service.disable()
    expect(holds()).toEqual(['gate_disabled:handshake', 'sign_out_pending:explicit'])
    await service.drainAckOutbox()
    expect(gateway!.leaseCompletions).toHaveLength(0)

    // 放行轮换 → 登出收尾：sign_out_pending 精确换手为 signed_out。
    gateway.releaseRotations()
    await signingOut
    expect(holds()).toEqual(['gate_disabled:handshake', 'signed_out:explicit'])
    expect(outboxSnapshot()).toEqual(before)

    // 登录只解 signed_out，门禁那条留着。
    currentUserId = USER
    await service.reconcile()
    expect(holds()).toEqual(['gate_disabled:handshake'])

    // 开启 + 握手：此时集合里只有 handshake hold，握手应清干净。
    expect(service!.acceptWriteContract().accepted).toBe(true)
    await service!.enable()
    await waitForStatus(service!, (s) => s.linkState === 'online', 10_000)
    await waitFor(() => holds().length === 0, 8_000, 'handshake cleared the remaining hold')
    await waitFor(() => countOutbox() === 0, 12_000, 'outbox drained at the end')
    expect(gateway!.leaseCompletions).toHaveLength(1)
  }, 60_000)

  it('D. 两个 explicit 依次解除：任一残留都禁止出站', async () => {
    await bootOnline()
    await enqueueAck('lease-mh-d1', '66666666-6666-4666-8666-666666666666')
    const before = outboxSnapshot()

    service!.revokeWriteContract()
    await service!.prepareForSignOut()
    expect(holds()).toEqual(['contract_revoked:explicit', 'signed_out:explicit'])

    // 第一步：只解 signed_out。contract_revoked 仍在。
    currentUserId = USER
    await service!.reconcile()
    expect(holds()).toContain('contract_revoked:explicit')
    expect(holds()).not.toContain('signed_out:explicit')
    await service!.drainAckOutbox()
    expect(gateway!.leaseCompletions).toHaveLength(0)

    // 第二步：解 contract_revoked。此时 hold 集合只剩门禁那条，仍然不能发。
    expect(service!.acceptWriteContract().accepted).toBe(true)
    expect(holds()).not.toContain('contract_revoked:explicit')
    await service!.drainAckOutbox()
    expect(gateway!.leaseCompletions).toHaveLength(0)
    expect(outboxSnapshot()).toEqual(before)

    // 第三步：修好门禁 + 握手，才真正恢复。
    await service!.enable()
    await waitForStatus(service!, (s) => s.linkState === 'online', 10_000)
    await waitFor(() => countOutbox() === 0, 12_000, 'outbox drained after both explicit holds cleared')
    expect(holds()).toEqual([])
    expect(gateway!.leaseCompletions).toHaveLength(1)
  }, 45_000)

  it('E. 同一原因重复 stop 幂等：一次 release 即可解除', async () => {
    await bootOnline()
    await enqueueAck('lease-mh-e1', '77777777-7777-4777-8777-777777777777')
    const before = outboxSnapshot()

    service!.revokeWriteContract()
    service!.revokeWriteContract()
    service!.revokeWriteContract()
    expect(holds()).toEqual(['contract_revoked:explicit'])

    expect(service!.acceptWriteContract().accepted).toBe(true)
    expect(holds()).toEqual([])
    await service!.drainAckOutbox()
    expect(outboxSnapshot()).toEqual(before)

    await service!.enable()
    await waitForStatus(service!, (s) => s.linkState === 'online', 10_000)
    await waitFor(() => countOutbox() === 0, 12_000, 'outbox drained after a single release')
    expect(gateway!.leaseCompletions).toHaveLength(1)
  }, 45_000)

  it('F. explicit hold 存在时到达的握手不能解除它', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice({ tokenExpiresAt: Date.now() - 1 })
    await enableSwitch(paths)
    gateway.holdRotations()

    const lines: string[] = []
    service = makeService({ registrar: realRegistrar(), log: (line) => lines.push(line) })
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online', 8_000)
    await waitFor(() => gateway!.rotations.length === 1, 8_000, 'rotation in flight')

    await enqueueAck('lease-mh-f1', '88888888-8888-4888-8888-888888888888')
    const before = outboxSnapshot()

    const signingOut = service.prepareForSignOut()
    expect(holds()).toEqual(['sign_out_pending:explicit'])

    // 强制断连 → handleClose → scheduleReconnect → connect → 新握手 → hello_ok。
    const connectionsBefore = gateway.connections
    gateway.dropLiveConnections()
    await waitFor(() => gateway!.connections > connectionsBefore, 15_000, 'reconnect after drop')
    await waitFor(
      () => lines.some((l) => l.includes('handshake kept the worker paused; holds=sign_out_pending(explicit)')),
      15_000,
      'handshake rejected by the explicit hold'
    )

    // 握手发生了，hold 没变，HTTP 没增加。
    expect(holds()).toEqual(['sign_out_pending:explicit'])
    expect(gateway!.leaseCompletions).toHaveLength(0)
    expect(outboxSnapshot()).toEqual(before)

    gateway.releaseRotations()
    await signingOut
    expect(holds()).toEqual(['signed_out:explicit'])
  }, 60_000)

  it('G. sign_out_pending → signed_out 原子换手，不存在空集瞬间', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice({ tokenExpiresAt: Date.now() - 1 })
    await enableSwitch(paths)
    gateway.holdRotations()

    const lines: string[] = []
    service = makeService({ registrar: realRegistrar(), log: (line) => lines.push(line) })
    await service.start()
    await waitForStatus(service, (s) => s.linkState === 'online', 8_000)
    await waitFor(() => gateway!.rotations.length === 1, 8_000, 'rotation in flight')

    const signingOut = service.prepareForSignOut()
    expect(holds()).toEqual(['sign_out_pending:explicit'])

    gateway.releaseRotations()
    await signingOut
    expect(holds()).toEqual(['signed_out:explicit'])

    // 原子性证据：先加后删。加 `signed_out` 的那行日志里，`sign_out_pending`
    // 仍在集合中；随后才出现它的解除行。若顺序反过来，第一条日志会显示只有
    // `signed_out`（或空集），那就是一个可观测的发送窗口。
    expect(
      lines.some(
        (l) =>
          l.includes('stopped (signed_out, release=explicit)') &&
          l.includes('sign_out_pending(explicit),signed_out(explicit)')
      )
    ).toBe(true)
    expect(lines.some((l) => l.includes('hold released (sign_out_pending); holds=signed_out(explicit)'))).toBe(true)

    currentUserId = USER
    await service.reconcile()
    expect(holds()).toEqual([])
    await waitForStatus(service, (s) => s.linkState === 'online', 10_000)
  }, 60_000)

  it('H. start() 不会绕过已存在的 explicit hold', async () => {
    gateway = await startMockGateway({ allowedTools: ALL_TOOLS, grantEpoch: 1 })
    gatewayUrl = gateway.url
    const { paths } = await seedDevice()
    await enableSwitch(paths)
    await enqueueAck('lease-mh-h1', '99999999-9999-4999-8999-999999999999')
    const before = outboxSnapshot()

    service = makeService({ log: () => undefined })
    // start 之前就撤回写入确认。这是**唯一**能在启动前建立 explicit hold
    // 且不会在启动时被握手顺带清掉的入口（它同时加了 `user` 暂停，所以
    // 启动门禁会失败并补记一条 gate_disabled）。
    service.revokeWriteContract()
    expect(holds()).toEqual(['contract_revoked:explicit'])

    await service.start()
    await new Promise((resolve) => setTimeout(resolve, 300))

    expect(gateway.leaseCompletions).toHaveLength(0)
    expect(outboxSnapshot()).toEqual(before)
    expect(holds()).toEqual(['contract_revoked:explicit', 'gate_disabled:handshake'])
    expect(gateway.connections).toBe(0)
  }, 30_000)

  it('I. 同一 reason 的多个入口合并为一条，一次显式恢复即清空', async () => {
    await bootOnline()
    await enqueueAck('lease-mh-i1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    const before = outboxSnapshot()

    // 三个入口指向同一个逻辑条件「远程访问被关闭」：
    // ① 用户关闭；② reconcile 再次观测到 disabled；③ 用户再关一次。
    await service!.disable()
    await service!.reconcile()
    await service!.disable()

    expect(holds()).toEqual(['gate_disabled:handshake'])
    await service!.drainAckOutbox()
    expect(gateway!.leaseCompletions).toHaveLength(0)
    expect(outboxSnapshot()).toEqual(before)

    // 业务上只有一个条件，所以一次 enable + 握手就该清空。
    // 若这里需要「开三次」才能恢复，说明 reason 被当成了多所有者，是缺陷。
    await service!.enable()
    await waitForStatus(service!, (s) => s.linkState === 'online', 10_000)
    await waitFor(() => countOutbox() === 0, 12_000, 'outbox drained after a single enable')
    expect(holds()).toEqual([])
    expect(gateway!.leaseCompletions).toHaveLength(1)
  }, 45_000)

  it('J. 诊断快照不可变：改返回值不影响内部集合', async () => {
    await bootOnline()
    service!.revokeWriteContract()
    expect(holds()).toEqual(['contract_revoked:explicit'])

    const snapshot = service!.diagnose().ackHolds
    expect(snapshot).toHaveLength(1)
    // 篡改返回值的每一项（数组本身 + 元素对象）。
    snapshot.push({ reason: 'injected', release: 'handshake' })
    snapshot[0]!.reason = 'tampered'
    snapshot[0]!.release = 'handshake'

    // 内部集合一个字都没变。
    expect(holds()).toEqual(['contract_revoked:explicit'])
    // 且快照里不含任何凭据字段名。
    expect(JSON.stringify(service!.diagnose().ackHolds)).not.toMatch(/token|secret|private/i)
  }, 30_000)
})
