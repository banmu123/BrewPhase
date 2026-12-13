import { app } from 'electron'
import type { EventEmitter } from 'node:events'
import { appendFileSync, mkdirSync, statSync, renameSync, existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 主进程文件日志（tee）：console 输出原样保留，同时追加到
 * `<userData>/logs/main.log`。
 *
 * 用途：**为「应用打不开 / 界面卡死」这类无法现场复现的问题留证据**——
 * bootstrap 各阶段的打点都会落盘，用户回报时看日志最后停在哪一段即可定位。
 *
 * 简单 rotate：超过 5MB 改名为 main.old.log（只保留一代），避免无限增长。
 * 同步 appendFileSync：日志量小（每行 <200B），阻塞可忽略；不做异步队列——
 * 恰恰需要「崩溃前最后一行一定写进去了」。
 */

const MAX_LOG_BYTES = 5 * 1024 * 1024

let logFile: string | null = null

function timestamp(): string {
  return new Date().toISOString()
}

function rotateIfNeeded(): void {
  if (!logFile) return
  try {
    if (existsSync(logFile) && statSync(logFile).size > MAX_LOG_BYTES) {
      renameSync(logFile, logFile.replace(/main\.log$/, 'main.old.log'))
    }
  } catch {
    // rotate 失败不影响主流程
  }
}

/**
 * 启动文件日志。`dir` 由调用方显式传入（**必须在 `app.setPath('userData')`
 * 之后**——否则日志会写到 Electron 默认的 brewphase-desktop 目录而不是
 * 打包版的 BrewPhase 目录，发布前第一版就踩过这个坑）。
 */
export function startFileLogging(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true })
    logFile = join(dir, 'main.log')
    rotateIfNeeded()
    write(`--- app start (${app.getVersion()}, ${process.platform}) ---`)
  } catch (error) {
    console.error('[logging] start failed', error)
    logFile = null
  }
}

/** 追加一行到日志文件（带时间戳）；失败静默——日志不能反过来影响应用。 */
export function write(line: string): void {
  if (!logFile) return
  try {
    appendFileSync(logFile, `[${timestamp()}] ${line}\n`, 'utf8')
  } catch {
    // 磁盘满 / 权限问题：放弃写入
  }
}

/**
 * 「管道另一头已经不在了」这一类错误码。
 *
 * 触发场景都很常见：终端被关掉、`app | head` 提前退出、父进程（Electron
 * dev server、IDE 的任务面板、CI 的 step）先走一步。此时**没有任何接收方**，
 * 重试永远不会成功，唯一正确的处理是静默丢弃。
 */
const BROKEN_PIPE_CODES = new Set(['EPIPE', 'ERR_STREAM_DESTROYED', 'ECONNRESET', 'ERR_IPC_CHANNEL_CLOSED'])

/**
 * 给输出流装 `error` 监听，让「写日志」不再能把整个主进程带走。
 *
 * ## 为什么必须有这一层
 *
 * Node 的 `console.*` 最终落到 `process.stdout/stderr.write`。管道断开时
 * 写操作会**异步 emit `error`**；一个 `error` 事件如果没有监听器，Node 就把它
 * 升级成 `uncaughtException`——应用直接退出，抛出点还停在 `console.warn` 上，
 * 看起来像是业务代码炸了，实际只是没人读日志。
 *
 * `try/catch` 抓不到它：错误不是同步抛出的。
 *
 * 所以监听器里**绝对不能抛**。非管道类错误（磁盘满、fd 耗尽）也只记一行到
 * 文件日志——报错路径本身再报错，等于用打点把进程打死。
 *
 * 必须在 `teeConsole()` **之前**调用：先装好兜底，再接管 console。
 */
/** 只要能装 `error` 监听就够——不要求是完整的 WritableStream（测试要能替身）。 */
type ErrorListenable = Pick<EventEmitter, 'on'>

export function guardStdio(
  streams: ReadonlyArray<ErrorListenable | undefined | null> = [process.stdout, process.stderr]
): void {
  for (const stream of streams) {
    // Windows 的 GUI 子系统下面可能**根本没有** stdout/stderr（打包版双击
    // 启动时常见）。为不存在的流装监听器会抛 TypeError，那就是「修 EPIPE
    // 反而让应用起不来」——比原问题更糟。
    if (!stream || typeof stream.on !== 'function') continue
    stream.on('error', (error: NodeJS.ErrnoException) => {
      if (error?.code && BROKEN_PIPE_CODES.has(error.code)) return
      write(`[stdio] output stream error: ${error?.code ?? error?.message ?? 'unknown'}`)
    })
  }
}

/** 把任意值转成一行日志文本；循环引用等序列化失败不能让日志本身抛错。 */
function formatArg(item: unknown): string {
  if (typeof item === 'string') return item
  if (item instanceof Error) return `${item.message}\n${item.stack ?? ''}`
  try {
    return JSON.stringify(item) ?? String(item)
  } catch {
    // 循环引用 / BigInt / getter 抛错：退回 toString，仍然拿不到就标注类型。
    try {
      return String(item)
    } catch {
      return `[unserializable ${typeof item}]`
    }
  }
}

/** 包装 console：原样输出到 stdout/stderr（保留调试通道），同时落盘。 */
export function teeConsole(): void {
  const originalLog = console.log.bind(console)
  const originalError = console.error.bind(console)
  const originalWarn = console.warn.bind(console)
  console.log = (...args: unknown[]): void => {
    originalLog(...args)
    write(args.map(formatArg).join(' '))
  }
  console.error = (...args: unknown[]): void => {
    originalError(...args)
    write(`[error] ${args.map(formatArg).join(' ')}`)
  }
  // `warn` 之前漏了：Remote 服务的日志走的就是 `console.warn`
  // （`index.ts` 里 `log: (line) => console.warn(line)`），所以它既不进
  // 文件日志，又是最容易撞上 EPIPE 的那一条——管道断开时第一个崩的就是它。
  console.warn = (...args: unknown[]): void => {
    originalWarn(...args)
    write(`[warn] ${args.map(formatArg).join(' ')}`)
  }
}
