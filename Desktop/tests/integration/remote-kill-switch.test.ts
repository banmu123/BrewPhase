import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
import { createRemoteService, type RemoteService } from '../../src/main/remote/remote-service'
import {
  createDeviceStore,
  deviceStorePaths,
  generateDeviceKeyPair,
  readRemoteState,
  type RemoteSecretBox
} from '../../src/main/remote/device-identity'
import type { WebSocketFactory } from '../../src/main/remote/link-client'
import type { TestWebSocket } from '../helpers/ws-client'
import { REMOTE_TOOLS, type RemoteGrant } from '../../src/shared/contracts/remote'
import { REMOTE_ACCESS_VISIBLE } from '../../src/renderer/src/shared/feature-visibility'

/**
 * Phase 2：Desktop Remote Access Kill Switch。
 *
 * ## 为什么这些用例不用真实 WSS
 *
 * 真实 WSS（`mock-gateway` + `ws-client`）验证的是「协议能不能跑通」，它擅长
 * 证明 happy path，却不擅长证明**没发生的事**：
 *
 * - 「关掉之后没有新 socket」需要断言 socket 创建次数 = 0；
 * - 「旧连接的 close 回调不再接管状态」需要把回调**攥在手里**，在关机之后再
 *   触发一次；
 * - 「退避定时器被清掉了」需要等一个真实的 500ms 窗口。
 *
 * 所以这里注入一个**完全可控的 WebSocket 替身**（`createControlledSocket`）：
 * `open()` / `deliver()` / `finishClose()` 全由测试调用。被测的是
 * `RemoteService` 的真实状态机与真实 `createLinkTransport`，只有最外层的
 * 字节通道被换掉。
 *
 * 断言全部落在**主进程行为**上（socket 是否被创建 / 被关闭、状态机、缓存、
 * grant 上下文），没有一条只检查 UI。
 */

const USER = 'user-1'
const DEVICE_ID = 'dev-kill-switch'
const DEVICE_TOKEN = 'bp_dev_kill_switch_0000001'
const ALL_TOOLS = [...REMOTE_TOOLS]

/** 协议线格式的 grant（`RemoteGrant` 就是 wire type：snake_case）。 */
const GRANT_A: RemoteGrant = {
  grant_ctx: 'gc_a',
  grant_id: 'grt_a',
  client_id: 'chatgpt',
  client_name: 'ChatGPT',
  scopes: ['records:read'] as RemoteGrant['scopes'],
  bound_user_id: USER,
  epoch: 1
}

// MARK: - 可控 socket

type CloseCall = { code: number; reason: string }

type ControlledSocket = TestWebSocket & {
  url: string
  headers: Record<string, string>
  sentFrames: string[]
  closeCall: CloseCall | null
  /** 模拟连接建立完成（触发 onopen）。 */
  open(): void
  /** 模拟收到一帧（触发 onmessage）。 */
  deliver(raw: string): void
  /** 模拟连接断开（触发 onclose）。 */
  finishClose(code: number, reason: string): void
}

function createControlledSocket(url: string, options: { headers?: Record<string, string> }): ControlledSocket {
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

// MARK: - 固定装置

let dir: string
let handle: DatabaseHandle
let services: ToolServices
let service: RemoteService | null = null
let harness: Harness
let logs: string[]
let currentUserId: string | null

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

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brewphase-kill-switch-'))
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
  service = null
})

afterEach(async () => {
  await service?.stop()
  service = null
  handle.close()
  rmSync(dir, { recursive: true, force: true })
})

function makeService(): RemoteService {
  return createRemoteService({
    db: handle.db,
    services,
    currentUserId: () => currentUserId,
    baseDir: dir,
    cloudOrigin: 'https://cloud.test',
    secretBox: memoryBox(),
    webSocketFactory: harness.factory,
    clientVersion: '0.2.5-test',
    log: (line) => logs.push(line)
  })
}

/** 预置一份设备凭据（等价于「这台电脑已经配过对」）。 */
async function seedDevice(): Promise<void> {
  const paths = deviceStorePaths(dir)
  const store = createDeviceStore(paths, memoryBox())
  const { privateKey } = generateDeviceKeyPair()
  const saved = await store.save({
    deviceId: DEVICE_ID,
    boundUserId: USER,
    cloudOrigin: 'https://cloud.test',
    deviceToken: DEVICE_TOKEN,
    privateKey,
    registeredAt: Date.now()
  })
  expect(saved.ok).toBe(true)
}

/**
 * 打开开关（等价于用户上次已经在设置页里启用过）。
 *
 * P2-B2B-5.5A：同时写入当前版本的撤销契约确认——`enable()` 现在要求它。
 * 这一组用例考的是开关与落盘，不是确认流程（确认见 remote-service 的
 * 「撤销契约确认门禁」与 device-identity 的单测）。
 */
async function writeEnabledState(enabled: boolean): Promise<void> {
  const { writeRemoteState } = await import('../../src/main/remote/device-identity')
  const { REMOTE_WRITE_CONTRACT_VERSION } = await import('../../src/shared/contracts/remote-write')
  writeRemoteState(deviceStorePaths(dir), {
    version: 3,
    autoConnect: enabled,
    pauseReasons: [],
    cloudOrigin: 'https://cloud.test',
    writeContract: {
      version: REMOTE_WRITE_CONTRACT_VERSION,
      acceptedAtMs: Date.now(),
      userId: USER
    }
  })
}

function helloOkFrame(): string {
  return JSON.stringify({
    v: 1,
    type: 'hello_ok',
    ts: Date.now(),
    connection_id: 'conn_test',
    instance_id: 'test-gw',
    server_time: Date.now(),
    heartbeat_ms: 20_000,
    idle_timeout_ms: 60_000,
    max_inflight: 2,
    max_frame_bytes: 1024 * 1024,
    allowed_tools: ALL_TOOLS,
    grant_epoch: 1,
    grants: [GRANT_A]
  })
}

function grantUpdateFrame(): string {
  return JSON.stringify({
    v: 1,
    type: 'grant_update',
    ts: Date.now(),
    grant_epoch: 2,
    op: 'install',
    grant: { ...GRANT_A, grant_ctx: 'gc_b', grant_id: 'grt_b', epoch: 2 }
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(
        `timeout waiting for condition; status=${JSON.stringify(service?.status())} logs=${JSON.stringify(logs)}`
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/**
 * P2-B2B-5.5A：显式启用。
 *
 * `enable()` 现在要求当前账户已确认当前版本的撤销契约。这一组用例的焦点是
 * 开关与连接状态机，所以统一在这里补上确认（走真实的落盘路径），而不是把
 * 13 个调用点各自改写。
 */
async function enableWithAck(): ReturnType<NonNullable<typeof service>['enable']> {
  service!.acceptWriteContract()
  return service!.enable()
}

/** 开启 → 建 socket → 握手 → online。 */
async function goOnline(): Promise<ControlledSocket> {
  await enableWithAck()
  const socket = harness.latest()
  socket.open()
  socket.deliver(helloOkFrame())
  await waitFor(() => service!.status().linkState === 'online')
  return socket
}

// MARK: - P2-A 单一权威 / fail-closed

describe('P2-A 开关的单一权威与 fail-closed', () => {
  it('state.json 缺失 → 默认关闭，一次 socket 都不建', async () => {
    await seedDevice()
    service = makeService()
    await service.start()

    const status = service.status()
    expect(status.enabled).toBe(false)
    expect(status.linkState).toBe('idle')
    // missing 是全新安装的常态：状态面如实给出，但界面不当错误提示。
    expect(status.stateProblem).toBe('missing')
    expect(harness.sockets).toHaveLength(0)
  })

  it('state.json 损坏 → fail-closed（关闭）+ 一条可排障的诊断日志', async () => {
    await seedDevice()
    const paths = deviceStorePaths(dir)
    mkdirSync(paths.dir, { recursive: true })
    writeFileSync(paths.statePath, '{ this is not json', 'utf8')

    service = makeService()
    await service.start()

    const status = service.status()
    expect(status.enabled).toBe(false)
    // 界面要能解释「开关为什么自己关了」：损坏标记进 RemoteStatus。
    expect(status.stateProblem).toBe('corrupt')
    expect(harness.sockets).toHaveLength(0)
    expect(logs.some((line) => line.includes('state.json is corrupt'))).toBe(true)
    // 诊断日志里不能出现凭据
    expect(logs.join('\n')).not.toContain(DEVICE_TOKEN)
  })

  it('state.json 损坏 → 一次成功落盘后，损坏诊断重置为 none', async () => {
    await seedDevice()
    const paths = deviceStorePaths(dir)
    mkdirSync(paths.dir, { recursive: true })
    writeFileSync(paths.statePath, '{ this is not json', 'utf8')

    service = makeService()
    await service.start()
    expect(service.status().stateProblem).toBe('corrupt')

    // 用户重新开启：写回一份合法 state.json，启动时的诊断不再成立。
    const status = await enableWithAck()
    expect(status.enabled).toBe(true)
    expect(status.stateProblem).toBe('none')
    expect(status.switchPersistProblem).toBe('none')
  })

  it('enabled=false 时 start() 不建连（即便设备凭据齐全）', async () => {
    await seedDevice()
    await writeEnabledState(false)
    service = makeService()
    await service.start()

    expect(harness.sockets).toHaveLength(0)
    expect(service.status().deviceId).toBe(DEVICE_ID)
    expect(service.status().linkState).toBe('idle')
  })

  it('enabled=false 时其它恢复入口（resume / reconcile）也不能建连', async () => {
    await seedDevice()
    await writeEnabledState(false)
    service = makeService()
    await service.start()

    // 电源唤醒与账户广播都会走这两条路径：它们必须同样被门禁挡住。
    await service.resume()
    await service.reconcile()

    expect(harness.sockets).toHaveLength(0)
    expect(service.status().linkState).toBe('idle')
  })

  it('REMOTE_ACCESS_VISIBLE=true 只影响界面可见性，不构成授权判据', async () => {
    // R2K4 起入口开放，但这条断言继续把「UI 开关不是安全开关」钉在测试里：
    // 即使入口可见，主进程仍然按 state.json 行事（当前为 false → 不连）。
    expect(REMOTE_ACCESS_VISIBLE).toBe(true)
    await seedDevice()
    service = makeService()
    await service.start()
    expect(harness.sockets).toHaveLength(0)

    // 反过来：一旦用户显式开启（IPC 是唯一入口），主进程照常建连——
    // 说明决策权在主进程的 enabled，而不在这个可见性常量。
    await enableWithAck()
    expect(harness.sockets).toHaveLength(1)
    expect(service.status().enabled).toBe(true)
  })
})

// MARK: - P2-B 关闭必须真正断开

describe('P2-B 关闭必须真正断开', () => {
  it('disable() 关闭在线连接：status/bye 先发，socket 关闭，缓存与授权清空', async () => {
    await seedDevice()
    await writeEnabledState(true)
    service = makeService()
    await service.start()
    const socket = harness.latest()
    socket.open()
    socket.deliver(helloOkFrame())
    await waitFor(() => service!.status().linkState === 'online')
    expect(service.status().grants).toHaveLength(1)

    const status = await service.disable()

    expect(status.enabled).toBe(false)
    expect(status.linkState).toBe('idle')
    expect(status.grants).toHaveLength(0)
    expect(socket.readyState).toBe(3)
    expect(socket.closeCall).toEqual({ code: 1000, reason: 'disabled' })

    // 关闭前必须显式告诉 Cloud「我不服务了」，再发 bye——
    // 裸 close 会被 Cloud 当成临时故障继续排队。
    const types = socket.sentFrames.map((raw) => JSON.parse(raw).type)
    expect(types).toContain('hello')
    expect(types).toContain('status')
    expect(types).toContain('bye')
    // 取**最后**一帧 status：握手成功时也会上报一次 serviceable=true，
    // 关闭这一帧必须是 false（前面那帧是关闭前的正常上报）。
    const statusFrame = socket.sentFrames
      .map((raw) => JSON.parse(raw))
      .filter((frame) => frame.type === 'status')
      .pop()
    expect(statusFrame.serviceable).toBe(false)
    expect(statusFrame.reason).toBe('remote_disabled')

    const diagnosis = service.diagnose()
    expect(diagnosis.cacheEntries).toBe(0)
    expect(diagnosis.inflight).toBe(0)
    expect(diagnosis.socketOpen).toBe(false)
  })

  it('disable() 清掉尚未执行的退避重连（关闭后不再产生新 socket）', async () => {
    await seedDevice()
    service = makeService()
    await service.start()
    const socket = await goOnline()

    // 网络抖动 → 进入 backoff 并挂上 500ms 的定时器。
    socket.finishClose(1006, 'network lost')
    expect(service.status().linkState).toBe('backoff')

    await service.disable()
    expect(service.status().linkState).toBe('idle')

    // 首次退避落在 [500, 1000]ms；等过整个区间，仍然不应有新 socket。
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    expect(harness.sockets).toHaveLength(1)
    expect(service.status().linkState).toBe('idle')
  })

  it('关闭后旧连接的 close 回调不会再触发重连', async () => {
    await seedDevice()
    service = makeService()
    await service.start()
    const socket = await goOnline()

    // 把回调**先攥住**：模拟「运行时已经把这次回调排进了队列」。
    const staleClose = socket.onclose
    await service.disable()
    staleClose?.({ code: 1006, reason: 'late close', wasClean: false })

    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(service.status().linkState).toBe('idle')
    expect(harness.sockets).toHaveLength(1)
  })

  it('disable() 取消仍在 CONNECTING 的尝试：迟到的 onopen 不会发出 hello', async () => {
    await seedDevice()
    service = makeService()
    await service.start()

    await enableWithAck()
    const socket = harness.latest()
    expect(socket.readyState).toBe(0)
    const lateOpen = socket.onopen

    await service.disable()
    // 迟到的打开事件（关闭发生在握手之前）
    lateOpen?.({})

    expect(socket.sentFrames).toHaveLength(0)
    expect(socket.readyState).toBe(3)
    expect(service.status().linkState).toBe('idle')
  })

  it('关闭后「恢复」入口（resume，网络/电源恢复的同构路径）不会重新建连', async () => {
    await seedDevice()
    service = makeService()
    await service.start()
    await goOnline()
    await service.disable()

    // suspend/resume 是本机唯一会在断网/睡眠后主动拉起连接的通路。
    service.suspend()
    await service.resume()
    await waitFor(() => service!.status().linkState === 'idle')

    expect(harness.sockets).toHaveLength(1)
  })

  it('关闭期间到达的入站帧（hello_ok / grant_update）不改变任何状态', async () => {
    await seedDevice()
    service = makeService()
    await service.start()
    const socket = await goOnline()

    // 抓住入站回调，模拟关闭之后才被投递的帧（队列/调度顺序在真实运行时里
    // 不受我们控制）。两道闸门都必须成立：transport 的连接代际，以及
    // `handleFrame` 上的 enabled 判据。
    const lateFrame = socket.onmessage
    await service.disable()
    lateFrame?.({ data: helloOkFrame() })
    lateFrame?.({ data: grantUpdateFrame() })
    await new Promise((resolve) => setTimeout(resolve, 50))

    const status = service.status()
    expect(status.linkState).toBe('idle')
    expect(status.grants).toHaveLength(0)
    // online 只应出现一次（关闭之前那次）；迟到的 hello_ok 没有把状态翻上去。
    expect(logs.filter((line) => line.startsWith('[remote] online')).length).toBe(1)
  })
})

// MARK: - P2-D 重新开启 / 快速开关

describe('P2-D 重新开启与快速切换', () => {
  it('disable → enable 走正常握手恢复连接（不绕过任何认证）', async () => {
    await seedDevice()
    service = makeService()
    await service.start()
    await goOnline()
    await service.disable()

    await enableWithAck()
    const socket = harness.latest()
    expect(harness.sockets).toHaveLength(2)
    socket.open()
    socket.deliver(helloOkFrame())
    await waitFor(() => service!.status().linkState === 'online')

    expect(socket.headers.Authorization).toBe(`Bearer ${DEVICE_TOKEN}`)
    expect(service.status().enabled).toBe(true)
  })

  it('快速 开/关/开 只留下一条活连接，旧 socket 全部关闭', async () => {
    await seedDevice()
    service = makeService()
    await service.start()

    const first = await goOnline()
    await service.disable()
    await enableWithAck()

    const second = harness.latest()
    expect(second).not.toBe(first)
    expect(harness.sockets).toHaveLength(2)
    expect(first.readyState).toBe(3)

    second.open()
    second.deliver(helloOkFrame())
    await waitFor(() => service!.status().linkState === 'online')
    expect(service.diagnose().socketOpen).toBe(true)
    expect(service.status().grants).toHaveLength(1)
  })

  it('在途 disable 的收尾不会把随后 enable 建立的新连接按回 idle', async () => {
    await seedDevice()
    service = makeService()
    await service.start()

    // disable() 在返回前会 `await` 在途配对收尾。这段等待期间用户可以再次
    // 点开启：那次收尾绝不能把新连接的状态按回 idle（socket 会一直开着）。
    const pendingDisable = service.disable()
    await enableWithAck()

    expect(service.status().enabled).toBe(true)
    expect(service.status().linkState).toBe('connecting')

    await pendingDisable
    expect(service.status().linkState).toBe('connecting')
    expect(harness.sockets).toHaveLength(1)

    const socket = harness.latest()
    socket.open()
    socket.deliver(helloOkFrame())
    await waitFor(() => service!.status().linkState === 'online')
  })
})

// MARK: - 落盘失败时的 fail-closed

describe('开关落盘失败：本机一律 fail-closed', () => {
  /**
   * 把 `remote/` 目录换成同名文件：之后任何写入都会失败（ENOTDIR/EEXIST），
   * 用来模拟「磁盘不可写 / 配置被占用」。凭据已在 start() 时读进内存，
   * 所以身份门禁仍然通过——正好能把失败逼到落盘这一步。
   */
  function breakStateDirectory(): void {
    const paths = deviceStorePaths(dir)
    rmSync(paths.dir, { recursive: true, force: true })
    writeFileSync(paths.dir, 'not a directory', 'utf8')
  }

  it('enable() 落盘失败 → 内存回滚为关闭，且不建立任何连接', async () => {
    await seedDevice()
    service = makeService()
    await service.start()
    expect(harness.sockets).toHaveLength(0)

    // P2-B2B-5.5A：确认必须**先**在可写状态下完成——否则 enable() 会先被
    // 确认门禁拒绝（那也是一条 fail-closed，但测不到「落盘失败」这一条）。
    // 这里刻意不复用 enableWithAck()：它会在目录已被破坏之后再补确认。
    expect(service.acceptWriteContract().accepted).toBe(true)
    breakStateDirectory()
    const status = await service.enable()

    expect(status.enabled).toBe(false)
    expect(harness.sockets).toHaveLength(0)
    expect(status.lastError).toContain('could not save the remote access switch')
    // 界面据此弹「开关状态可能没有保存成功」，而不是把失败埋进事实列表。
    expect(status.switchPersistProblem).toBe('enable_failed')
    expect(logs.some((line) => line.includes('failed to persist the remote access switch'))).toBe(true)
  })

  it('disable() 落盘失败 → 仍然立即断开，并如实报告「重启后可能又开着」', async () => {
    await seedDevice()
    service = makeService()
    await service.start()
    const socket = await goOnline()

    breakStateDirectory()
    const status = await service.disable()

    expect(status.enabled).toBe(false)
    expect(status.linkState).toBe('idle')
    expect(socket.readyState).toBe(3)
    expect(status.lastError).toContain('the switch could not be saved')
    // 唯一一种「内存说关了、磁盘说开着」的分裂状态：必须醒目提示。
    expect(status.switchPersistProblem).toBe('disable_failed')
  })

  it('正常关闭 → switchPersistProblem 保持 none（不制造告警噪音）', async () => {
    await seedDevice()
    service = makeService()
    await service.start()
    await goOnline()

    const status = await service.disable()

    expect(status.enabled).toBe(false)
    expect(status.linkState).toBe('idle')
    expect(status.switchPersistProblem).toBe('none')
    // 正常关闭不是错误：连接错误告警逻辑（shouldHighlightLastError 同款语义）
    // 不因为关闭而触发。
    expect(status.stateProblem).toBe('none')
  })
})

// MARK: - Local MCP 不受影响

describe('Local MCP 与远程开关解耦', () => {
  it('开关切换不改动 Local MCP 的工具表面', async () => {
    // 远程只读面是写死的 8 个工具，本地 36 个工具的注册表由另一条链路持有。
    // 这里钉住「切换开关不动工具表」，真正的 stdio 端到端由 `pnpm mcp:build`
    // 与 `tests/unit/mcp-tools-structure.test.ts` 覆盖。
    const before = [...REMOTE_TOOLS].sort()

    await seedDevice()
    service = makeService()
    await service.start()
    await goOnline()
    await service.disable()
    await enableWithAck()

    expect([...REMOTE_TOOLS].sort()).toEqual(before)
    expect(REMOTE_TOOLS).toHaveLength(8)
  })
})

describe('R2K2 Stage A：停止类写盘失败必须 fail-closed', () => {
  it('disable 写盘失败（且无法删除状态文件）：本次运行不再出站，并给出 disable_failed 诊断，恢复后可显式重连', async () => {
    await seedDevice()
    await writeEnabledState(true)
    service = makeService()
    await service.start()
    const socket = harness.latest()
    socket.open()
    socket.deliver(helloOkFrame())
    await waitFor(() => service!.status().linkState === 'online')

    const statePath = deviceStorePaths(dir).statePath
    const socketsBefore = harness.sockets.length

    // 让 state.json 既写不进去（tmp+rename 失败）也删不掉。
    chmodSync(deviceStorePaths(dir).dir, 0o500)
    try {
      const status = await service.disable()

      // 1) 本次运行立即停止服务
      expect(status.enabled).toBe(false)
      expect(status.linkState).toBe('idle')
      // 2) 失败必须可观察，不得静默
      expect(status.switchPersistProblem).toBe('disable_failed')
      // 3) 关掉之后不得再产生新的出站连接
      const after = harness.sockets.length
      await sleep(300)
      expect(harness.sockets.length).toBe(after)
      expect(after).toBeGreaterThanOrEqual(socketsBefore)
    } finally {
      chmodSync(deviceStorePaths(dir).dir, 0o700)
    }

    // 4) 文件系统恢复后，必须通过**明确的用户操作**才能重连
    await enableWithAck()
    const reopened = harness.latest()
    reopened.open()
    reopened.deliver(helloOkFrame())
    await waitFor(() => service!.status().linkState === 'online')
    expect(service.status().enabled).toBe(true)
    expect(statePath.endsWith('state.json')).toBe(true)
  })

  it('停止语义在磁盘上真的落盘：disable 后重启读到的是「不连接」', async () => {
    await seedDevice()
    await writeEnabledState(true)
    service = makeService()
    await service.start()
    const socket = harness.latest()
    socket.open()
    socket.deliver(helloOkFrame())
    await waitFor(() => service!.status().linkState === 'online')

    await service.disable()
    service.stop()

    // 模拟重启：同一目录重新建一个服务，不应自行连接。
    service = makeService()
    await service.start()
    await sleep(300)
    expect(service.status().enabled).toBe(false)
    expect(service.status().linkState).not.toBe('online')
  })
})

describe('R2K4 Stage A：enterBlocked 与连接意愿写盘失败', () => {
  it('enterBlocked 写盘失败（也无法删除状态文件）：立即停服务，needsReauth 保持，enable() 不能绕过', async () => {
    await seedDevice()
    await writeEnabledState(true)
    service = makeService()
    currentUserId = USER
    await service.start()
    const socket = harness.latest()
    socket.open()
    socket.deliver(helloOkFrame())
    await waitFor(() => service!.status().linkState === 'online')

    // 换账号 → reconcile 会走 user_mismatch → enterBlocked；此刻让目录不可写。
    chmodSync(deviceStorePaths(dir).dir, 0o500)
    try {
      currentUserId = 'someone-else'
      await service.reconcile()

      const status = service.status()
      expect(status.linkState).toBe('blocked')
      expect(status.needsReauth).toBe(true)
      expect(status.switchPersistProblem).toBe('disable_failed')
      // 阻断后不得再出站
      const after = harness.sockets.length
      await sleep(300)
      expect(harness.sockets.length).toBe(after)
      expect(readRemoteState(deviceStorePaths(dir)).autoConnect).toBe(true)
    } finally {
      chmodSync(deviceStorePaths(dir).dir, 0o700)
      currentUserId = USER
    }

    // 普通恢复不能绕过 blocked：needsReauth 仍然拦着
    await enableWithAck()
    expect(service.status().linkState).toBe('blocked')
    expect(service.status().needsReauth).toBe(true)
    expect(harness.sockets.length).toBeGreaterThanOrEqual(1)
  })

  it('连接意愿写盘失败：enable() 整体回滚、不建连、设备凭据不被删除', async () => {
    await seedDevice()
    await writeEnabledState(false)
    service = makeService()
    currentUserId = USER
    await service.start()
    expect(service.status().linkState).toBe('idle')

    chmodSync(deviceStorePaths(dir).dir, 0o500)
    try {
      const status = await enableWithAck()
      // fail-closed：意愿没有可靠落盘 → 不允许连接，且整体回滚
      expect(status.enabled).toBe(false)
      expect(status.linkState).toBe('idle')
      expect(status.switchPersistProblem).toBe('enable_failed')
      expect(harness.sockets.length).toBe(0)
      // 设备凭据不被删除（不能为了掩盖意愿失败而毁掉信任）
      const store = createDeviceStore(deviceStorePaths(dir), memoryBox())
      expect((await store.load()).status).toBe('ok')
    } finally {
      chmodSync(deviceStorePaths(dir).dir, 0o700)
    }

    // 文件系统恢复后：明确操作可以重新设置意愿
    const ok = await enableWithAck()
    expect(ok.enabled).toBe(true)
    expect(readRemoteState(deviceStorePaths(dir)).autoConnect).toBe(true)
  })
})
