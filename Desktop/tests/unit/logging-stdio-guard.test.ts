import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'

import { guardStdio } from '../../src/main/logging'

/**
 * 输出流兜底（P2-B2B-5.7+）。
 *
 * ## 这条测试防的是什么
 *
 * 真实事故：主进程把 Remote 服务的日志接到 `console.warn`，用
 * `electron-vite dev | head -60` 启动。`head` 读满 60 行就退出，管道读端关闭；
 * 下一条日志写入时 socket 报 `EPIPE`，因为 `process.stderr` 没有 `error`
 * 监听器，Node 把它升级成 `uncaughtException`，整个应用退出：
 *
 * ```
 * Uncaught Exception:
 * Error: write EPIPE
 *     at Socket._write (node:net:1336:8)
 *     at [kWriteToConsole] (node:internal/console/constructor:311:16)
 *     at console.warn (node:internal/console/constructor:435:26)
 * ```
 *
 * 关键点：**`try/catch` 抓不到**。错误是流上异步 emit 的事件，不是同步抛出，
 * 所以只能在流上装监听器。
 */
describe('guardStdio：管道断开不得带走主进程', () => {
  /** 冒充 `process.stdout`／`process.stderr` 的最小对象。 */
  function fakeStream(): EventEmitter & { on: EventEmitter['on'] } {
    return new EventEmitter()
  }

  it('EPIPE 被静默吞掉，不抛', () => {
    const stream = fakeStream()
    guardStdio([stream])

    const error = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
    // 没有监听器时，emit('error') 会直接抛出；有监听器才是「被处理」。
    expect(() => stream.emit('error', error)).not.toThrow()
  })

  it('同类的管道关闭错误也一并吞掉（ERR_STREAM_DESTROYED / ECONNRESET）', () => {
    const stream = fakeStream()
    guardStdio([stream])

    for (const code of ['ERR_STREAM_DESTROYED', 'ECONNRESET', 'ERR_IPC_CHANNEL_CLOSED']) {
      const error = Object.assign(new Error(code), { code })
      expect(() => stream.emit('error', error), code).not.toThrow()
    }
  })

  it('非管道错误同样不抛（报错路径自己不能报错）', () => {
    const stream = fakeStream()
    guardStdio([stream])

    // 磁盘满 / fd 耗尽：值得记一行，但**绝不能**在这个监听器里再抛一次，
    // 否则等于用「记录日志失败」把进程打死。
    const error = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
    expect(() => stream.emit('error', error)).not.toThrow()
  })

  it('流不存在时跳过，不抛（Windows GUI 子系统可能没有 stdout）', () => {
    // 打包版双击启动时 process.stdout 可能是 undefined。为它装监听器会抛
    // TypeError——那是「修 EPIPE 反而让应用起不来」，比原问题更糟。
    expect(() => guardStdio([undefined, null, {} as never])).not.toThrow()
  })

  it('默认同时守护 stdout 与 stderr', () => {
    // 不传参数即生产用法：两个流都必须被装上监听器。
    // 这里只验证「装上了」，不真的往 process 流里发射错误——那会污染
    // 测试进程自己的输出。
    const before = {
      out: process.stdout.listenerCount('error'),
      err: process.stderr.listenerCount('error')
    }
    guardStdio()
    expect(process.stdout.listenerCount('error')).toBe(before.out + 1)
    expect(process.stderr.listenerCount('error')).toBe(before.err + 1)
  })
})
