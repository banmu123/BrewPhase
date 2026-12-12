import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MOCK_DEVICE_TOKEN } from '../helpers/mock-gateway'
import {
  createDeviceStore,
  deviceStorePaths,
  generateDeviceKeyPair,
  inspectRemoteState,
  readRemoteState,
  remoteWriteContractSatisfied,
  sameCloudOrigin,
  writeRemoteState,
  type RemoteSecretBox
} from '../../src/main/remote/device-identity'

/**
 * 设备身份与凭据存储。
 *
 * 这些用例覆盖的是 Spike 里实测到的**真实边界**：
 *
 * - `createPublicKey` 接受 SPKI 尾部垃圾 → 必须断言精确长度
 * - `crypto.verify` 对错误长度的签名返回 false 而不抛错 → 只认 `=== true`
 * - `safeStorage.decryptString(Buffer.alloc(0))` 不抛错 → 必须显式拒绝空密文
 * - `decryptStringAsync` 返回 `{shouldReEncrypt, result}` → 适配层统一形状
 */

/** 假 safeStorage：可控可用性与故障注入。 */
function fakeBox(overrides: Partial<RemoteSecretBox> = {}): RemoteSecretBox & {
  availableCalls: number
  failNextEncrypt: boolean
  failNextDecrypt: boolean
} {
  const state = {
    availableCalls: 0,
    failNextEncrypt: false,
    failNextDecrypt: false
  }
  const box = {
    available() {
      state.availableCalls += 1
      return true
    },
    async encrypt(plain: string) {
      if (state.failNextEncrypt) throw new Error('encrypt failed')
      // 简单的可逆变换，够用来验证「落盘不是明文」。
      return Buffer.from(`ENC:${plain}`, 'utf8')
    },
    async decrypt(payload: Buffer) {
      if (state.failNextDecrypt) throw new Error('decrypt failed')
      const text = payload.toString('utf8')
      if (!text.startsWith('ENC:')) throw new Error('not a valid ciphertext')
      return text.slice(4)
    },
    ...overrides
  }
  return Object.assign(box, state, {
    get availableCalls() {
      return state.availableCalls
    },
    get failNextEncrypt() {
      return state.failNextEncrypt
    },
    set failNextEncrypt(value: boolean) {
      state.failNextEncrypt = value
    },
    get failNextDecrypt() {
      return state.failNextDecrypt
    },
    set failNextDecrypt(value: boolean) {
      state.failNextDecrypt = value
    }
  })
}

let dir: string
let paths: ReturnType<typeof deviceStorePaths>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'brewphase-remote-id-'))
  paths = deviceStorePaths(dir)
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function makeIdentity() {
  const { privateKey } = generateDeviceKeyPair()
  return {
    deviceId: 'dev-1',
    boundUserId: 'user-1',
    cloudOrigin: 'https://cloud.example.com',
    deviceToken: MOCK_DEVICE_TOKEN,
    privateKey,
    registeredAt: Date.now()
  }
}

describe('device.json 的读写与加密', () => {
  it('往返正确，且文件里没有明文 deviceId / token / 私钥', async () => {
    const box = fakeBox()
    const store = createDeviceStore(paths, box)
    const saved = await store.save(makeIdentity())
    expect(saved.ok).toBe(true)

    const loaded = await store.load()
    expect(loaded.status).toBe('ok')
    if (loaded.status !== 'ok') return
    expect(loaded.identity.deviceId).toBe('dev-1')
    expect(loaded.identity.deviceToken).toBe(MOCK_DEVICE_TOKEN)
    expect(loaded.identity.cloudOrigin).toBe('https://cloud.example.com')
    expect(loaded.identity.privateKey.asymmetricKeyType).toBe('ed25519')

    const raw = await import('node:fs').then((fs) => fs.readFileSync(paths.devicePath, 'utf8'))
    expect(raw).not.toContain(MOCK_DEVICE_TOKEN)
    expect(raw).not.toContain('dev-1')
    expect(raw).not.toContain('user-1')
    // 外层只有版本与代际号。
    expect(JSON.parse(raw).version).toBe(2)
    expect(JSON.parse(raw).alg).toBe('safeStorage-v1')
  })

  it('safeStorage 不可用时拒绝读写，且绝不落明文', async () => {
    const box = fakeBox({ available: () => false })
    const store = createDeviceStore(paths, box)
    expect(await store.load()).toEqual({ status: 'unavailable' })
    expect(await store.save(makeIdentity())).toEqual({ ok: false, reason: 'unavailable' })
    const fs = await import('node:fs')
    expect(fs.existsSync(paths.devicePath)).toBe(false)
  })

  it('密文损坏 → decrypt-failed，且不静默重建身份', async () => {
    const box = fakeBox()
    const store = createDeviceStore(paths, box)
    await store.save(makeIdentity())

    // 把 payload 改成一段无法解密的密文
    const fs = await import('node:fs')
    const envelope = JSON.parse(fs.readFileSync(paths.devicePath, 'utf8'))
    envelope.payload = Buffer.from('garbage', 'utf8').toString('base64')
    fs.writeFileSync(paths.devicePath, JSON.stringify(envelope))

    const loaded = await store.load()
    expect(loaded.status).toBe('failed')
    if (loaded.status === 'failed') expect(loaded.reason).toBe('decrypt-failed')
    // 关键：坏文件必须还在，等用户决定；不能自动换成一把新钥匙。
    expect(fs.existsSync(paths.devicePath)).toBe(true)
  })

  it('密钥损坏（长度不对）→ invalid-key，不覆盖原文件', async () => {
    const box = fakeBox()
    const store = createDeviceStore(paths, box)
    await store.save(makeIdentity())

    const fs = await import('node:fs')
    const envelope = JSON.parse(fs.readFileSync(paths.devicePath, 'utf8'))
    const stored = JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8').slice(4))
    // 截短私钥：Ed25519 PKCS8 必须是 48 字节
    stored.privateKeyPkcs8 = Buffer.alloc(20).toString('base64')
    envelope.payload = Buffer.from(`ENC:${JSON.stringify(stored)}`, 'utf8').toString('base64')
    fs.writeFileSync(paths.devicePath, JSON.stringify(envelope))

    const loaded = await store.load()
    expect(loaded.status).toBe('failed')
    if (loaded.status === 'failed') expect(loaded.reason).toBe('invalid-key')
    expect(fs.existsSync(paths.devicePath)).toBe(true)
  })
})

describe('forget 与轮换的并发保护（代际号）', () => {
  it('forget 先把代际号 +1 落盘，再删凭据', async () => {
    const store = createDeviceStore(paths, fakeBox())
    await store.save(makeIdentity())
    const before = store.currentGeneration()

    expect(await store.forget()).toEqual({ ok: true })
    expect(store.currentGeneration()).toBe(before + 1)
    const fs = await import('node:fs')
    expect(fs.existsSync(paths.devicePath)).toBe(false)
    // 代际号文件必须还在——删了它，崩溃恢复就认不出旧任务了。
    expect(fs.existsSync(paths.generationPath)).toBe(true)
  })

  it('forget 之后旧凭据不会被写回来（ST-32 的核心）', async () => {
    const box = fakeBox()
    const store = createDeviceStore(paths, box)
    await store.save(makeIdentity())

    // 模拟「一个旧任务在 forget 之前启动了保存」：它的 encrypt 还没完成。
    let releaseEncrypt: (() => void) | null = null
    const slowBox: RemoteSecretBox = {
      available: () => true,
      encrypt: (plain) =>
        new Promise<Buffer>((resolve) => {
          releaseEncrypt = () => resolve(Buffer.from(`ENC:${plain}`, 'utf8'))
        }),
      decrypt: box.decrypt
    }
    const slowStore = createDeviceStore(paths, slowBox)
    const pendingSave = slowStore.save(makeIdentity())

    // 等加密开始，然后 forget
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(await store.forget()).toEqual({ ok: true })
    expect(releaseEncrypt).not.toBeNull()
    releaseEncrypt!()

    const result = await pendingSave
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('stale-generation')

    const fs = await import('node:fs')
    expect(fs.existsSync(paths.devicePath)).toBe(false)
  })

  it('崩溃恢复后仍能识别旧任务已失效', async () => {
    const store = createDeviceStore(paths, fakeBox())
    await store.save(makeIdentity())
    const staleGeneration = store.currentGeneration()

    await store.forget()

    // 新进程（新 store 实例）读到的是更大的代际号。
    const fresh = createDeviceStore(paths, fakeBox())
    expect(fresh.currentGeneration()).toBeGreaterThan(staleGeneration)

    // 一个「记得旧代际号」的保存无法通过：它必须是旧实例才可能持有旧值，
    // 这里直接断言 reload 后的代际号已变，等价于旧任务无法再写。
    expect(await fresh.load()).toEqual({ status: 'empty' })
  })
})

describe('Cloud Origin 绑定（ST-31）', () => {
  it('相同 origin 的不同写法视为同一个', () => {
    expect(sameCloudOrigin('https://cloud.example.com', 'https://cloud.example.com/')).toBe(true)
    expect(sameCloudOrigin('https://cloud.example.com/a', 'https://cloud.example.com/b')).toBe(true)
  })

  it('不同 origin / 不同协议 / 不同端口 / 非法 URL 都不相等', () => {
    expect(sameCloudOrigin('https://cloud.example.com', 'https://evil.example.com')).toBe(false)
    expect(sameCloudOrigin('https://cloud.example.com', 'http://cloud.example.com')).toBe(false)
    expect(sameCloudOrigin('https://cloud.example.com', 'https://cloud.example.com:8443')).toBe(false)
    expect(sameCloudOrigin('not a url', 'https://cloud.example.com')).toBe(false)
  })

  it('保存的 cloudOrigin 能被读回，便于启动时比较', async () => {
    const store = createDeviceStore(paths, fakeBox())
    await store.save(makeIdentity())
    const loaded = await store.load()
    expect(loaded.status).toBe('ok')
    if (loaded.status !== 'ok') return
    expect(sameCloudOrigin(loaded.identity.cloudOrigin, 'https://cloud.example.com')).toBe(true)
    expect(sameCloudOrigin(loaded.identity.cloudOrigin, 'https://other.example.com')).toBe(false)
  })
})

describe('开关状态的 fail-closed 与诊断', () => {
  it('文件不存在 → 关闭，且 problem=missing（新装是正常情况，不算异常）', () => {
    const inspected = inspectRemoteState(paths)
    expect(inspected.state.autoConnect).toBe(false)
    expect(inspected.problem).toBe('missing')
  })

  it('文件不是合法 JSON → 关闭，problem=corrupt，绝不继承上一次的 enabled', async () => {
    writeRemoteState(paths, { version: 3, autoConnect: true, pauseReasons: [], cloudOrigin: 'https://cloud.example.com' })
    writeFileSync(paths.statePath, '{"version":1,"enabled":true', 'utf8')

    const inspected = inspectRemoteState(paths)
    expect(inspected.state.autoConnect).toBe(false)
    expect(inspected.problem).toBe('corrupt')
  })

  it('字段类型不对（enabled 是字符串）→ 关闭，problem=corrupt', () => {
    mkdirSync(paths.dir, { recursive: true })
    writeFileSync(paths.statePath, JSON.stringify({ version: 1, enabled: 'yes', cloudOrigin: 'x' }), 'utf8')

    const inspected = inspectRemoteState(paths)
    expect(inspected.state.autoConnect).toBe(false)
    expect(inspected.problem).toBe('corrupt')
  })

  it('路径不可读（父目录被同名文件占住）→ 关闭，problem=unreadable', () => {
    rmSync(paths.dir, { recursive: true, force: true })
    writeFileSync(paths.dir, 'not a directory', 'utf8')

    const inspected = inspectRemoteState(paths)
    expect(inspected.state.autoConnect).toBe(false)
    expect(inspected.problem).toBe('unreadable')
  })

  it('合法文件 → 原样读回，problem=null', async () => {
    writeRemoteState(paths, { version: 3, autoConnect: true, pauseReasons: [], cloudOrigin: 'https://cloud.example.com' })
    const inspected = inspectRemoteState(paths)
    expect(inspected.state).toEqual({ version: 3, autoConnect: true, pauseReasons: [], cloudOrigin: 'https://cloud.example.com', writeContract: null })
    expect(inspected.problem).toBe(null)
    expect(readRemoteState(paths)).toEqual(inspected.state)
  })
})

describe('v1 → v2 状态迁移（R2K1）', () => {
  const writeLegacy = (payload: unknown): void => {
    mkdirSync(paths.dir, { recursive: true })
    writeFileSync(paths.statePath, JSON.stringify(payload), 'utf8')
  }

  it('v1 enabled=true → autoConnect=true、无暂停原因，且已落盘为 v3', () => {
    writeLegacy({ version: 1, enabled: true, cloudOrigin: 'https://cloud.example.com' })

    const inspected = inspectRemoteState(paths)
    expect(inspected.migrated).toBe(true)
    expect(inspected.problem).toBe(null)
    expect(inspected.state.autoConnect).toBe(true)
    expect(inspected.state.pauseReasons).toEqual([])

    // 迁移必须真的落盘：再读一次不能再触发迁移。
    const second = inspectRemoteState(paths)
    expect(second.migrated).toBe(false)
    expect(second.state).toEqual({ version: 3, autoConnect: true, pauseReasons: [], cloudOrigin: 'https://cloud.example.com', writeContract: null })
  })

  it('v1 enabled=false → autoConnect=false（不推断用户曾同意自动连接）', () => {
    writeLegacy({ version: 1, enabled: false, cloudOrigin: 'https://cloud.example.com' })

    const inspected = inspectRemoteState(paths)
    expect(inspected.migrated).toBe(true)
    expect(inspected.state.autoConnect).toBe(false)
    expect(inspected.state.pauseReasons).toEqual([])
  })

  it('迁移后 cloudOrigin 原样保留', () => {
    writeLegacy({ version: 1, enabled: true, cloudOrigin: 'https://keep.example.com:8443' })
    expect(inspectRemoteState(paths).state.cloudOrigin).toBe('https://keep.example.com:8443')
  })

  it('v2 合法文件 → 原样读回，migrated=false', () => {
    writeRemoteState(paths, { version: 3, autoConnect: true, pauseReasons: ['user'], cloudOrigin: 'https://cloud.example.com' })
    const inspected = inspectRemoteState(paths)
    expect(inspected.migrated).toBe(false)
    expect(inspected.problem).toBe(null)
    expect(inspected.state.pauseReasons).toEqual(['user'])
  })

  it('未知版本（version=3）→ fail-closed', () => {
    writeLegacy({ version: 3, autoConnect: true, pause: false, cloudOrigin: 'https://cloud.example.com' })
    const inspected = inspectRemoteState(paths)
    expect(inspected.state.autoConnect).toBe(false)
    expect(inspected.problem).toBe('corrupt')
  })

  it('迁移落盘失败 → fail-closed，不得沿用磁盘上未能持久化的连接意愿', () => {
    writeLegacy({ version: 1, enabled: true, cloudOrigin: 'https://cloud.example.com' })
    chmodSync(paths.dir, 0o500)
    try {
      const inspected = inspectRemoteState(paths)
      expect(inspected.state.autoConnect).toBe(false)
      expect(inspected.state.pauseReasons).toEqual([])
      expect(inspected.problem).toBe('corrupt')
      expect(inspected.migrated).toBe(false)
    } finally {
      chmodSync(paths.dir, 0o700)
    }
  })
})

describe('v2 → v3 迁移（R2K3）', () => {
  const writeV2 = (payload: unknown): void => {
    mkdirSync(paths.dir, { recursive: true })
    writeFileSync(paths.statePath, JSON.stringify(payload), 'utf8')
  }

  it('v2 pause=false → pauseReasons=[]，autoConnect 与 cloudOrigin 保留', () => {
    writeV2({ version: 2, autoConnect: true, pause: false, cloudOrigin: 'https://keep.example.com' })
    const inspected = inspectRemoteState(paths)
    expect(inspected.migrated).toBe(true)
    expect(inspected.state).toEqual({
      version: 3,
      autoConnect: true,
      pauseReasons: [],
      cloudOrigin: 'https://keep.example.com',
      // 迁移不替用户补签新契约（P2-B2B-5.5A）：升级后必须重新确认。
      writeContract: null
    })
  })

  it('v2 pause=true → ["user"]（升级不得擅自解除旧暂停）', () => {
    writeV2({ version: 2, autoConnect: true, pause: true, cloudOrigin: 'https://cloud.example.com' })
    const inspected = inspectRemoteState(paths)
    expect(inspected.migrated).toBe(true)
    expect(inspected.state.pauseReasons).toEqual(['user'])
    // 再读一次：已经是 v3，不再触发迁移
    expect(inspectRemoteState(paths).migrated).toBe(false)
  })

  it('v3 里重复或乱序的原因会被归一化', () => {
    writeV2({
      version: 3,
      autoConnect: true,
      pauseReasons: ['security', 'user', 'user', 'session'],
      cloudOrigin: 'https://cloud.example.com'
    })
    expect(inspectRemoteState(paths).state.pauseReasons).toEqual(['user', 'session', 'security'])
  })

  it('v3 含未知原因 → fail-closed', () => {
    writeV2({ version: 3, autoConnect: true, pauseReasons: ['billing'], cloudOrigin: 'https://cloud.example.com' })
    const inspected = inspectRemoteState(paths)
    expect(inspected.state.autoConnect).toBe(false)
    expect(inspected.problem).toBe('corrupt')
  })

  it('未知版本（4）→ fail-closed', () => {
    writeV2({ version: 4, autoConnect: true, pauseReasons: [], cloudOrigin: 'https://cloud.example.com' })
    const inspected = inspectRemoteState(paths)
    expect(inspected.state.autoConnect).toBe(false)
    expect(inspected.problem).toBe('corrupt')
  })
})


/**
 * P2-B2B-5.5A：撤销契约确认的判定（纯函数）。
 *
 * 这一组用例锁的是「什么时候算已确认」——它是启用远程写入的唯一判据，
 * 任何一条放宽都会让未读过限制的用户被放行。
 */
describe('撤销契约确认（P2-B2B-5.5A）', () => {
  const base = {
    version: 3 as const,
    autoConnect: true,
    pauseReasons: [],
    cloudOrigin: 'https://cloud.example.com'
  }
  const ack = (over: Partial<{ version: number; acceptedAtMs: number; userId: string | null }> = {}) => ({
    version: 1,
    acceptedAtMs: 1_700_000_000_000,
    userId: 'user-a',
    ...over
  })

  it('没有确认记录 → 未确认', () => {
    expect(remoteWriteContractSatisfied({ ...base, writeContract: null }, 'user-a')).toBe(false)
    // 缺字段（旧文件）与显式 null 等价
    const withoutField: typeof base & { writeContract?: null } = { ...base }
    expect(remoteWriteContractSatisfied(withoutField as never, 'user-a')).toBe(false)
  })

  it('版本一致 + 同账户 → 已确认', () => {
    expect(remoteWriteContractSatisfied({ ...base, writeContract: ack() }, 'user-a')).toBe(true)
  })

  it('旧版本确认不算（升级后必须重新确认）', () => {
    expect(remoteWriteContractSatisfied({ ...base, writeContract: ack({ version: 0 }) }, 'user-a')).toBe(
      false
    )
  })

  it('未来版本确认也不算（降级安装后不知道那份文本写了什么）', () => {
    expect(remoteWriteContractSatisfied({ ...base, writeContract: ack({ version: 99 }) }, 'user-a')).toBe(
      false
    )
  })

  it('换账户不继承前一个人的同意', () => {
    expect(remoteWriteContractSatisfied({ ...base, writeContract: ack() }, 'user-b')).toBe(false)
  })

  it('未登录（userId=null）时任何确认都不成立', () => {
    expect(remoteWriteContractSatisfied({ ...base, writeContract: ack() }, null)).toBe(false)
    expect(remoteWriteContractSatisfied({ ...base, writeContract: ack() }, '')).toBe(false)
    expect(
      remoteWriteContractSatisfied({ ...base, writeContract: ack({ userId: null }) }, 'user-a')
    ).toBe(false)
  })

  it('多设备各自独立：一台确认不会让另一台变成已确认', () => {
    // 第二台设备用**另一个** userData 目录（等价于另一台机器）。
    const otherDir = mkdtempSync(join(tmpdir(), 'bp-contract-b-'))
    const otherPaths = deviceStorePaths(otherDir)
    try {
      writeRemoteState(paths, { ...base, writeContract: ack() })
      writeRemoteState(otherPaths, { ...base, writeContract: null })
      expect(remoteWriteContractSatisfied(readRemoteState(paths), 'user-a')).toBe(true)
      expect(remoteWriteContractSatisfied(readRemoteState(otherPaths), 'user-a')).toBe(false)
    } finally {
      rmSync(otherDir, { recursive: true, force: true })
    }
  })

  it('确认记录可被 readRemoteState 原样读回', () => {
    writeRemoteState(paths, { ...base, writeContract: ack() })
    const read = readRemoteState(paths)
    expect(read.writeContract).toEqual(ack())
    expect(remoteWriteContractSatisfied(read, 'user-a')).toBe(true)
  })
})
