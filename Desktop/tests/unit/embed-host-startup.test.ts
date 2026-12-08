import { EventEmitter } from 'node:events'
import type { createServer } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import { EmbedHost, EMBED_HOST_CANCELLED } from '../../src/main/embed-host'

/**
 * EmbedHost **启动错误路径**的确定性回归测试（Phase 4.2-R2C）。
 *
 * 为什么不用真实 `listen`：真实内核上「listen 之前就 error」这类时序无法稳定
 * 制造（端口冲突要抢、EACCES 要权限），而这条路径恰恰是启动可靠性的关键：
 * 它曾经让 `start()` 返回的 Promise **永久 pending**，`index.ts` 里
 * `await embedHost.start()` 因此永远不返回（bootstrap 卡死）。
 *
 * 因此这里注入一台可控的 fake server，直接按需 emit `error` / 触发 listening。
 * 生产路径不受影响：`EmbedHost` 的 `deps.createServer` 默认就是 `node:http`。
 */
class FakeServer extends EventEmitter {
  listenCalls = 0
  closeCalls = 0
  /** `address()` 返回值；null 表示「端口分配失败」。 */
  port: number | null
  /** true = listen 回调排进微任务（模拟成功）；false = 由测试手动触发。 */
  autoListen: boolean
  private pendingListening: (() => void) | null = null

  constructor(options: { port?: number | null; autoListen?: boolean } = {}) {
    super()
    this.port = options.port === undefined ? 41234 : options.port
    this.autoListen = options.autoListen ?? true
  }

  listen(_port: number, _host: string, callback?: () => void): this {
    this.listenCalls += 1
    if (!callback) return this
    if (this.autoListen) {
      queueMicrotask(() => callback())
      return this
    }
    // 故意挂起：让测试先制造 error，再手动放行 listening。
    this.pendingListening = callback
    return this
  }

  /** 测试专用：触发「晚到的 listening 回调」。 */
  fireListening(): void {
    const callback = this.pendingListening
    this.pendingListening = null
    callback?.()
  }

  address(): { port: number; address: string; family: string } | null {
    if (this.port === null) return null
    return { port: this.port, address: '127.0.0.1', family: 'IPv4' }
  }

  close(callback?: (error?: Error) => void): this {
    this.closeCalls += 1
    callback?.()
    return this
  }
}

function hostWith(getServer: () => FakeServer): EmbedHost {
  return new EmbedHost({ createServer: (() => getServer()) as unknown as typeof createServer })
}

function fakeError(code: string, message = code): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code })
}

describe('EmbedHost 启动：错误路径与生命周期', () => {
  it('listen 成功 → resolve，origin() 与返回值一致，只 listen 一次', async () => {
    const fake = new FakeServer({ port: 41500 })
    const host = hostWith(() => fake)
    const origin = await host.start()
    expect(origin).toBe('http://127.0.0.1:41500')
    expect(host.origin()).toBe(origin)
    expect(fake.listenCalls).toBe(1)
  })

  it('listen **之前**发生 error → Promise 立即 reject（不再永久 pending）', async () => {
    const fake = new FakeServer({ autoListen: false })
    const host = hostWith(() => fake)
    const pending = host.start()

    // 关键时序：此时 this.server 还是 null（listen 尚未成功）。
    fake.emit('error', fakeError('EACCES', 'listen EACCES: permission denied'))

    await expect(pending).rejects.toThrow('permission denied')
    expect(host.origin()).toBeNull()
  })

  it('listen 之前 error 后，Promise 不会二次 reject（无 unhandled rejection）', async () => {
    const fake = new FakeServer({ autoListen: false })
    const host = hostWith(() => fake)
    const pending = host.start()
    const settled = vi.fn()
    void pending.then(settled, settled)

    fake.emit('error', fakeError('EACCES'))
    fake.emit('error', fakeError('EACCES')) // 重复事件
    await expect(pending).rejects.toThrow()
    await Promise.resolve()
    expect(settled).toHaveBeenCalledTimes(1)
  })

  it('listen **之后**发生 error → 清理状态（origin 变 null），已 resolve 的 Promise 不受影响', async () => {
    const fake = new FakeServer({ port: 41600 })
    const host = hostWith(() => fake)
    const origin = await host.start()
    expect(host.origin()).toBe(origin)

    // 运行期错误：不能让 origin() 继续指着一个已经死掉的端口。
    fake.emit('error', fakeError('ECONNRESET', 'socket hang up'))
    expect(host.origin()).toBeNull()
  })

  it('启动失败后再次 start → 能重新启动（指向新 server）', async () => {
    const first = new FakeServer({ autoListen: false })
    let current = first
    const host = hostWith(() => current)

    const failed = host.start()
    first.emit('error', fakeError('EADDRINUSE', 'port in use'))
    await expect(failed).rejects.toThrow('port in use')
    expect(host.origin()).toBeNull()

    // 第二次尝试：新的 server 正常监听。
    const second = new FakeServer({ port: 41700 })
    current = second
    const origin = await host.start()
    expect(origin).toBe('http://127.0.0.1:41700')
    expect(host.origin()).toBe(origin)
    expect(second.listenCalls).toBe(1)
  })

  it('重复 start（已成功）→ 返回同一 origin，且不再新建 server', async () => {
    const fake = new FakeServer({ port: 41800 })
    let created = 0
    const host = new EmbedHost({
      createServer: (() => {
        created += 1
        return fake
      }) as unknown as typeof createServer
    })

    const first = await host.start()
    const second = await host.start()
    expect(second).toBe(first)
    expect(created).toBe(1)
  })

  it('并发 start → 复用同一个 Promise，只 createServer 一次', async () => {
    const fake = new FakeServer({ port: 41850 })
    let created = 0
    const host = new EmbedHost({
      createServer: (() => {
        created += 1
        return fake
      }) as unknown as typeof createServer
    })

    const [a, b] = await Promise.all([host.start(), host.start()])
    expect(a).toBe(b)
    expect(created).toBe(1)
  })

  it('历史 server 的延迟 error → 不污染新 server 的状态', async () => {
    const first = new FakeServer({ autoListen: false })
    let current = first
    const host = hostWith(() => current)

    const failed = host.start()
    first.emit('error', fakeError('EACCES'))
    await expect(failed).rejects.toThrow()

    const second = new FakeServer({ port: 41900 })
    current = second
    const origin = await host.start()
    expect(host.origin()).toBe(origin)

    // 旧 server 的事件在**新 server 已就绪之后**才到达：必须被忽略。
    first.emit('error', fakeError('ENOTCONN', 'stale server event'))
    expect(host.origin()).toBe(origin)
  })

  it('address() 拿不到端口 → reject 并关闭 server', async () => {
    const fake = new FakeServer({ port: null })
    const host = hostWith(() => fake)
    await expect(host.start()).rejects.toThrow('分配端口失败')
    expect(host.origin()).toBeNull()
    expect(fake.closeCalls).toBe(1)
  })

  it('listen 因 error 落定后，晚到的 listening 回调不能把状态写成「已启动」', async () => {
    const fake = new FakeServer({ port: 41950, autoListen: false })
    const host = hostWith(() => fake)
    const pending = host.start()

    fake.emit('error', fakeError('EACCES'))
    await expect(pending).rejects.toThrow()

    // 极端时序：内核先报错，事后仍回调 listening。此时必须关闭 server 且不写状态。
    fake.fireListening()
    await Promise.resolve()
    expect(host.origin()).toBeNull()
    expect(fake.closeCalls).toBe(1)
  })
})

/**
 * 有界地观察一个 Promise 的落定状态。
 *
 * 存在的理由：本文件要证明的是「**不会落定**」（旧实现的缺陷），而
 * `await expect(p).rejects` 在那种情况下只能靠 vitest 的 5s 超时失败，
 * 既慢又读不出「pending」这个结论。这里用固定上限换一个可读的三态。
 */
async function settleState(
  promise: Promise<unknown>,
  ms = 120
): Promise<'pending' | 'resolved' | 'rejected'> {
  let state: 'pending' | 'resolved' | 'rejected' = 'pending'
  void promise.then(
    () => {
      state = 'resolved'
    },
    () => {
      state = 'rejected'
    }
  )
  await new Promise((resolve) => setTimeout(resolve, ms))
  return state
}

describe('EmbedHost 生命周期：启动期间 stop()', () => {
  it('start pending → stop：Promise 及时以 EMBED_HOST_CANCELLED reject，Server 被关闭', async () => {
    const fake = new FakeServer({ autoListen: false })
    const host = hostWith(() => fake)

    const pending = host.start()
    expect(host.origin()).toBeNull()
    host.stop()

    await expect(pending).rejects.toMatchObject({ code: EMBED_HOST_CANCELLED })
    expect(fake.closeCalls).toBe(1)
    expect(host.origin()).toBeNull()
  })

  it('start pending → stop → 迟到的 listening 回调：Server 不再被设为当前实例', async () => {
    const fake = new FakeServer({ port: 42001, autoListen: false })
    const host = hostWith(() => fake)

    const pending = host.start()
    host.stop()
    await expect(pending).rejects.toMatchObject({ code: EMBED_HOST_CANCELLED })

    fake.fireListening()
    await Promise.resolve()
    expect(host.origin()).toBeNull()
    // close 只做一次（abort 已关过，迟到的回调不能再关一次）
    expect(fake.closeCalls).toBe(1)
  })

  it('start pending → stop → 迟到的 error：不重复 reject，也不污染后续启动', async () => {
    const first = new FakeServer({ autoListen: false })
    let current = first
    const host = hostWith(() => current)

    const pending = host.start()
    const settled = vi.fn()
    void pending.then(settled, settled)

    host.stop()
    await expect(pending).rejects.toMatchObject({ code: EMBED_HOST_CANCELLED })

    first.emit('error', fakeError('ECONNRESET', 'late error after stop'))
    await Promise.resolve()
    expect(settled).toHaveBeenCalledTimes(1)

    const second = new FakeServer({ port: 42002 })
    current = second
    const origin = await host.start()
    expect(origin).toBe('http://127.0.0.1:42002')
    expect(host.origin()).toBe(origin)
  })

  it('start pending → stop → 立即再次 start：新建 Server（不复用被取消的 Promise）', async () => {
    const first = new FakeServer({ autoListen: false })
    let current = first
    const host = hostWith(() => current)

    const cancelled = host.start()
    host.stop()

    const second = new FakeServer({ port: 42003 })
    current = second
    const restarted = host.start()
    expect(restarted).not.toBe(cancelled)
    await expect(restarted).resolves.toBe('http://127.0.0.1:42003')
    await expect(cancelled).rejects.toMatchObject({ code: EMBED_HOST_CANCELLED })
    expect(second.listenCalls).toBe(1)
  })

  it('start 成功 → stop：关闭当前 Server，origin 变 null', async () => {
    const fake = new FakeServer({ port: 42004 })
    const host = hostWith(() => fake)
    await host.start()

    host.stop()
    expect(host.origin()).toBeNull()
    expect(fake.closeCalls).toBe(1)
  })

  it('start 成功 → stop → start：可重新创建并启动新 Server', async () => {
    const first = new FakeServer({ port: 42005 })
    let current = first
    const host = hostWith(() => current)
    await host.start()
    host.stop()

    const second = new FakeServer({ port: 42006 })
    current = second
    const origin = await host.start()
    expect(origin).toBe('http://127.0.0.1:42006')
    expect(second.listenCalls).toBe(1)
  })

  it('stop 连续调用两次：幂等，不重复关闭、不抛错', async () => {
    const fake = new FakeServer({ port: 42007 })
    const host = hostWith(() => fake)
    await host.start()

    host.stop()
    host.stop()
    expect(fake.closeCalls).toBe(1)
    expect(host.origin()).toBeNull()
  })

  it('并发 start → stop：所有调用观察到同一个取消结果', async () => {
    const fake = new FakeServer({ autoListen: false })
    const host = hostWith(() => fake)

    const a = host.start()
    const b = host.start()
    expect(b).toBe(a)

    host.stop()
    await expect(a).rejects.toMatchObject({ code: EMBED_HOST_CANCELLED })
    await expect(b).rejects.toMatchObject({ code: EMBED_HOST_CANCELLED })
    expect(fake.closeCalls).toBe(1)
  })

  it('listen error → stop：Promise 只落定一次，Server 只关一次', async () => {
    const fake = new FakeServer({ autoListen: false })
    const host = hostWith(() => fake)

    const pending = host.start()
    const settled = vi.fn()
    void pending.then(settled, settled)

    fake.emit('error', fakeError('EACCES'))
    await expect(pending).rejects.toThrow('EACCES')

    host.stop()
    await Promise.resolve()
    expect(settled).toHaveBeenCalledTimes(1)
    expect(fake.closeCalls).toBe(1)
  })

  it('listening → stop 的边界时序：先成功再 stop，最终状态跟随调用顺序', async () => {
    const fake = new FakeServer({ port: 42008, autoListen: false })
    const host = hostWith(() => fake)

    const pending = host.start()
    fake.fireListening() // 先让 listening 生效
    const origin = await pending
    expect(host.origin()).toBe(origin)

    host.stop() // 再 stop
    expect(host.origin()).toBeNull()
    expect(fake.closeCalls).toBe(1)
  })
})

/**
 * Legacy control：**逐字复刻** `790e0196` 之前的实现，仅用于差分对照。
 *
 * 为什么不直接拿旧文件跑测试：旧实现没有 `EmbedHostDeps` 注入点，测试传进去的
 * fake server 会被忽略、退回真实 `node:http`，于是「10/10 FAIL」只证明接口不兼容，
 * 不能证明旧错误路径被复现（R2C 报告的表述已按此撤回）。
 *
 * 这里把旧逻辑原样搬进测试文件：同样的 `if (this.server !== server) return`、
 * 同样的 stop()，因此可以在**同一台 FakeServer** 上对新旧两套逻辑做真差分。
 */
class LegacyEmbedHost {
  private server: FakeServer | null = null
  private port: number | null = null

  constructor(private readonly make: () => FakeServer) {}

  start(): Promise<string> {
    if (this.server && this.port) return Promise.resolve(`http://127.0.0.1:${this.port}`)
    return new Promise((resolve, reject) => {
      const server = this.make()
      server.on('error', (error: Error) => {
        // ← 旧实现的原始判断（缺陷所在）
        if (this.server !== server) return
        this.server = null
        this.port = null
        reject(error)
      })
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        const port = typeof address === 'object' && address ? address.port : 0
        if (!port) {
          server.close()
          reject(new Error('embed host 分配端口失败'))
          return
        }
        this.server = server
        this.port = port
        resolve(`http://127.0.0.1:${port}`)
      })
    })
  }

  stop(): void {
    this.server?.close()
    this.server = null
    this.port = null
  }

  origin(): string | null {
    if (this.port === null || this.server === null) return null
    return `http://127.0.0.1:${this.port}`
  }
}

describe('legacy control：旧实现的缺陷差分', () => {
  it('旧逻辑：listen 之前 error → 有界等待后仍是 pending（缺陷复现）', async () => {
    const fake = new FakeServer({ autoListen: false })
    const legacy = new LegacyEmbedHost(() => fake)

    const pending = legacy.start()
    fake.emit('error', fakeError('EACCES'))

    expect(await settleState(pending)).toBe('pending')
  })

  it('新逻辑：同一时序 → reject（修复生效）', async () => {
    const fake = new FakeServer({ autoListen: false })
    const host = hostWith(() => fake)

    const pending = host.start()
    fake.emit('error', fakeError('EACCES'))

    expect(await settleState(pending)).toBe('rejected')
  })

  it('旧逻辑：pending 期间 stop → 仍 pending，且那台 Server 从未被 close（缺陷复现）', async () => {
    const fake = new FakeServer({ autoListen: false })
    const legacy = new LegacyEmbedHost(() => fake)

    const pending = legacy.start()
    legacy.stop()

    expect(await settleState(pending)).toBe('pending')
    expect(fake.closeCalls).toBe(0)
  })

  it('新逻辑：pending 期间 stop → 取消 reject，且 Server 被 close（修复生效）', async () => {
    const fake = new FakeServer({ autoListen: false })
    const host = hostWith(() => fake)

    const pending = host.start()
    host.stop()

    expect(await settleState(pending)).toBe('rejected')
    expect(fake.closeCalls).toBe(1)
  })
})
