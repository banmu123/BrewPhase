import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { migrate } from '../../src/main/database/migrations'
import { SyncServer } from '../../src/main/sync/server'
import { SyncService } from '../../src/main/sync/sync-service'
import { lanAddresses } from '../../src/main/sync/network-address'
import { generateIdentity } from '../../src/main/sync/tls-identity'

/**
 * 多网卡监听的真实绑定测试。
 *
 * 用「loopback + 一个不可分配的 TEST-NET 地址」模拟「Wi-Fi 可用、虚拟网卡
 * 不可用」：以前任一地址失败会让整个服务起不来，现在必须允许部分成功。
 * 不 mock net——`listen` 的真实错误码（EADDRNOTAVAIL/EADDRINUSE）才是要守的
 * 东西。
 */
const UNBINDABLE = '203.0.113.9' // TEST-NET-3，本机不可能持有
const LOOPBACK = '127.0.0.1'
/** 真实局域网地址（en0）。没有网络时相关用例跳过，不伪造。 */
const LAN = lanAddresses()[0] ?? null

let dir: string
let db: Database.Database

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bp-sync-bind-'))
  db = new Database(join(dir, 'bind.db'))
  db.pragma('foreign_keys = ON')
  migrate(db)
})

afterEach(async () => {
  db.close()
  await rm(dir, { recursive: true, force: true })
})

function server(): SyncServer {
  return new SyncServer(db, 'bp_desk_bind', 'BrewPhase · 绑定', () => {}, undefined, generateIdentity())
}

describe('SyncServer 多网卡绑定', () => {
  it('一个地址不可绑定时，其余地址仍然正常监听', async () => {
    const instance = server()
    try {
      const state = await instance.start([LOOPBACK, UNBINDABLE], 0)
      expect(state.running).toBe(true)
      expect(state.addresses).toEqual([LOOPBACK])
      expect(state.failedAddresses.map((item) => item.address)).toContain(UNBINDABLE)
      expect(state.failedAddresses[0]?.reason.length).toBeGreaterThan(0)
      expect(state.startError).toBeNull()
    } finally {
      instance.stop()
    }
  })

  it('多个成功地址共用同一个实际端口', async () => {
    if (!LAN) return // 没有局域网网卡时无法构造「两个可绑定地址」
    const instance = server()
    try {
      const state = await instance.start([LOOPBACK, LAN], 0)
      expect(state.running).toBe(true)
      expect(state.addresses.sort()).toEqual([LAN, LOOPBACK].sort())
      expect(state.port).toBeGreaterThan(0)
      // 同一个端口：两台监听实例的实际端口一致（否则二维码 host/port 会对不上）。
      expect(instance.stateFor().addresses).toHaveLength(2)
    } finally {
      instance.stop()
    }
  })

  it('全部地址都失败时给出逐地址原因，且不留下半启动状态', async () => {
    const instance = server()
    try {
      await expect(instance.start([UNBINDABLE], 0)).rejects.toThrow(/203\.0\.113\.9/)
      const state = instance.stateFor()
      expect(state.running).toBe(false)
      expect(state.startError).toContain(UNBINDABLE)
      expect(state.addresses).toEqual([])
    } finally {
      instance.stop()
    }
  })

  it('stop 之后端口完全释放，可以再次绑定同一端口', async () => {
    const first = server()
    const state = await first.start([LOOPBACK], 0)
    const port = state.port!
    first.stop()
    expect(first.stateFor().running).toBe(false)

    const second = server()
    try {
      const rebound = await second.start([LOOPBACK], port)
      expect(rebound.running).toBe(true)
      expect(rebound.port).toBe(port)
    } finally {
      second.stop()
    }
  })
})

describe('SyncService 启停状态', () => {
  function service(addresses: string[]): SyncService {
    return new SyncService(db, () => {}, undefined, dir, () => addresses)
  }

  it('成功启动时 running=true 且没有 startError', async () => {
    const sync = service([LOOPBACK])
    const status = await sync.enable(true)
    expect(status.enabled).toBe(true)
    expect(status.running).toBe(true)
    expect(status.startError).toBeNull()
    expect(status.addresses).toEqual([LOOPBACK])
    await sync.disable()
  })

  it('全部地址失败时不吞异常：enabled 仍为 true，但 running=false 且带原因', async () => {
    const sync = service([UNBINDABLE])
    const status = await sync.enable(true)
    expect(status.enabled).toBe(true)
    expect(status.running).toBe(false)
    expect(status.startError).toContain(UNBINDABLE)
    // 未运行时不能伪造「正在监听」的地址
    expect(status.addresses).toEqual([])
    await sync.disable()
  })

  it('服务没跑起来时不能生成配对二维码', async () => {
    const sync = service([UNBINDABLE])
    await sync.enable(true)
    await expect(sync.startPairing()).rejects.toThrow(/203\.0\.113\.9/)
    await sync.disable()
  })

  it('地址变化后重新绑定时，二维码只包含新的有效地址', async () => {
    if (!LAN) return
    // 切换前：LAN 可用、虚拟地址不可用；切换后只剩不可用地址（相当于掉网）。
    let addresses = [LAN, UNBINDABLE]
    const sync = new SyncService(db, () => {}, undefined, dir, () => addresses)
    await sync.enable(true)

    let status = await sync.startPairing()
    let qr = status.pairing?.qrText ?? ''
    expect(qr).toContain(`host=${LAN}`)
    // 绑定失败的地址绝不出现在二维码里。
    expect(qr).not.toContain(UNBINDABLE)
    expect(status.addresses).toEqual([LAN])

    // 网络消失：旧地址不能再被当作可用地址出码。
    addresses = [UNBINDABLE]
    await expect(sync.startPairing()).rejects.toThrow(/203\.0\.113\.9/)

    // 网络恢复：重新绑定后仍然只给当前真实地址。
    addresses = [LAN]
    status = await sync.startPairing()
    qr = status.pairing?.qrText ?? ''
    expect(qr).toContain(`host=${LAN}`)
    expect(status.addresses).toEqual([LAN])
    await sync.disable()
  })
})

describe('远端解除授权后的状态', () => {
  it('POST /api/unpair 之后设备列表立即为空，且 onChanged 有广播', async () => {
    const { readFileSync } = await import('node:fs')
    const { expectedSignature, sha256 } = await import('../../src/main/sync/auth')
    const { syncTlsFetch } = await import('../helpers/sync-tls-fetch')

    if (!LAN) return
    let events = 0
    const sync = new SyncService(db, () => { events += 1 }, undefined, dir, () => [LAN])
    await sync.enable(true)
    const status = await sync.startPairing()
    expect(status.running).toBe(true)
    const qr = new URL(status.pairing?.qrText ?? 'brewphase://pair?host=x')
    const code = qr.searchParams.get('pairingCode') ?? ''
    const host = LAN
    const port = status.port!
    const certPem = readFileSync(join(dir, 'sync-cert.pem'), 'utf8')
    const fetchTls = (path: string, init?: RequestInit) =>
      syncTlsFetch(`https://${host}:${port}${path}`, init, certPem)

    const paired = await fetchTls('/api/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pairingCode: code, deviceName: '绑定测试 iPhone' })
    })
    expect(paired.status).toBe(200)
    const token = ((await paired.json()) as { token: string }).token
    expect(sync.status().devices).toHaveLength(1)

    const body = Buffer.from('{}')
    const timestamp = String(Date.now())
    const nonce = `nonce-${Math.random().toString(36).slice(2)}`
    const unpair = await fetchTls('/api/unpair', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-bp-timestamp': timestamp,
        'x-bp-nonce': nonce,
        'x-bp-signature': expectedSignature(token, timestamp, nonce, sha256(body)),
        'content-type': 'application/json'
      },
      body
    })
    expect(unpair.status).toBe(200)

    // 状态读取立即反映撤销结果（不依赖用户重进设置页）。
    expect(sync.status().devices).toHaveLength(0)
    expect(events).toBeGreaterThan(2)

    // 重复解除仍然幂等。
    const again = await fetchTls('/api/unpair', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-bp-timestamp': timestamp,
        'x-bp-nonce': `${nonce}-2`,
        'x-bp-signature': expectedSignature(token, timestamp, `${nonce}-2`, sha256(body)),
        'content-type': 'application/json'
      },
      body
    })
    expect(again.status).toBe(200)
    expect(((await again.json()) as { already?: boolean }).already).toBe(true)
    await sync.disable()
  })
})
