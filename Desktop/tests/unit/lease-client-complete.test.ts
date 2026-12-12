import { createServer, type Server } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createLeaseClient, httpOriginOf } from '../../src/main/remote/lease-client'

/**
 * P2-B2B-5.6：`completeById` 的**状态映射**必须逐项钉死。
 *
 * 这一层是 Outbox 唯一判断「删不删待办」的依据，任何一条映射写错都会造成
 * 两种严重后果之一：
 *
 * - 把失败当成功（删了待办）→ Cloud 永远收不到完成确认；
 * - 把永久错误当暂时错误 → 无限重试一张永远不会成功的 ACK。
 *
 * 所以这里用真实 HTTP server 打真实 fetch，不 Mock fetch。
 */
let server: Server
let origin: string
let received: { path: string; body: unknown; authorization: string | undefined }[] = []
let respond: (req: { path: string }) => { status: number; body: unknown } = () => ({
  status: 200,
  body: { ok: true }
})

beforeEach(async () => {
  received = []
  respond = () => ({ status: 200, body: { ok: true } })
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk as Buffer))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      received.push({
        path: req.url ?? '',
        body: raw ? JSON.parse(raw) : null,
        authorization: req.headers.authorization
      })
      const result = respond({ path: req.url ?? '' })
      res.statusCode = result.status
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(result.body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  origin = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const TOKEN = 'bp_dev_testtoken0123456789'

describe('completeById 的响应映射', () => {
  it('200 → delivered（含幂等的「已是终态」）', async () => {
    respond = () => ({ status: 200, body: { ok: true, grant_status: 'active' } })
    const client = createLeaseClient(origin, () => TOKEN)
    const outcome = await client.completeById('lease-1', 'proposal-1', 'completed', 'executed')
    expect(outcome).toEqual({ kind: 'delivered' })
    expect(received[0]!.path).toBe('/device/leases/lease-1/complete')
    expect(received[0]!.body).toEqual({
      result: 'completed',
      operation_status: 'executed',
      proposal_id: 'proposal-1'
    })
    expect(received[0]!.authorization).toBe(`Bearer ${TOKEN}`)
  })

  it('401 → retry（凭据未恢复，保留待办）', async () => {
    respond = () => ({ status: 401, body: { error: 'invalid_token' } })
    const outcome = await createLeaseClient(origin, () => TOKEN).completeById(
      'lease-1',
      'proposal-1',
      'completed',
      'executed'
    )
    expect(outcome).toEqual({ kind: 'retry', reason: 'invalid_token', httpStatus: 401 })
  })

  it('403 → retry（可能是 write disabled / 授权变更，不是永久失败）', async () => {
    respond = () => ({ status: 403, body: { error: 'WRITE_DISABLED' } })
    const outcome = await createLeaseClient(origin, () => TOKEN).completeById(
      'lease-1',
      'proposal-1',
      'completed',
      'executed'
    )
    expect(outcome).toMatchObject({ kind: 'retry', httpStatus: 403 })
  })

  it('404 NOT_FOUND → permanent（Lease 不存在或不属于本设备）', async () => {
    respond = () => ({ status: 404, body: { error: 'NOT_FOUND' } })
    const outcome = await createLeaseClient(origin, () => TOKEN).completeById(
      'lease-1',
      'proposal-1',
      'completed',
      'executed'
    )
    expect(outcome).toEqual({ kind: 'permanent', reason: 'NOT_FOUND', httpStatus: 404 })
  })

  it('404 BINDING_MISMATCH → permanent（proposal 绑定不符，重试无用）', async () => {
    respond = () => ({ status: 404, body: { error: 'BINDING_MISMATCH' } })
    const outcome = await createLeaseClient(origin, () => TOKEN).completeById(
      'lease-1',
      'other-proposal',
      'completed',
      'executed'
    )
    expect(outcome).toEqual({
      kind: 'permanent',
      reason: 'BINDING_MISMATCH',
      httpStatus: 404
    })
  })

  it('400 → permanent（请求体不合法，属实现缺陷）', async () => {
    respond = () => ({ status: 400, body: { error: 'invalid_arguments' } })
    const outcome = await createLeaseClient(origin, () => TOKEN).completeById(
      'lease-1',
      'proposal-1',
      'completed',
      'executed'
    )
    expect(outcome).toEqual({
      kind: 'permanent',
      reason: 'invalid_arguments',
      httpStatus: 400
    })
  })

  it('500 → retry（暂时性，保留并退避）', async () => {
    respond = () => ({ status: 500, body: { error: 'boom' } })
    const outcome = await createLeaseClient(origin, () => TOKEN).completeById(
      'lease-1',
      'proposal-1',
      'completed',
      'executed'
    )
    expect(outcome).toEqual({ kind: 'retry', reason: 'boom', httpStatus: 500 })
  })

  it('无 deviceToken → retry no_credentials，且不发出请求', async () => {
    const outcome = await createLeaseClient(origin, () => null).completeById(
      'lease-1',
      'proposal-1',
      'completed',
      'executed'
    )
    expect(outcome).toEqual({ kind: 'retry', reason: 'no_credentials', httpStatus: null })
    expect(received).toHaveLength(0)
  })

  it('ws:// 形态的 cloudOrigin 会归一化成 http（否则 fetch 报 unknown scheme）', async () => {
    // 与生产同主机同端口：ws → http 是等价映射。不归一化会表现为
    // 永远 retry network，且日志里只有 network 两个字。
    const wsOrigin = origin.replace('http://', 'ws://')
    const outcome = await createLeaseClient(wsOrigin, () => TOKEN).completeById(
      'lease-ws',
      'proposal-1',
      'completed',
      'executed'
    )
    expect(outcome).toEqual({ kind: 'delivered' })
    expect(received[0]!.path).toBe('/device/leases/lease-ws/complete')
  })

  it('连接被拒绝 → retry network', async () => {
    const client = createLeaseClient('http://127.0.0.1:1', () => TOKEN)
    const outcome = await client.completeById('lease-1', 'proposal-1', 'completed', 'executed')
    expect(outcome).toEqual({ kind: 'retry', reason: 'network', httpStatus: null })
  })
})

/**
 * P2-B2B-5.6.1：错误码的**精确**分类。
 *
 * 5.6 的映射是「404/400 一律 permanent」。这在一个网关插进来返回 HTML 404
 * 的部署里会造成永久丢待办——明明只是路由错配，却被判成「Lease 不存在」。
 * 5.6.1 改成：只有 Cloud 明确定义的业务码才 permanent，其余一律保守重试
 * （5 分钟起），并保留可诊断的原因。
 */
describe('错误码精确分类（5.6.1）', () => {
  const call = async (): Promise<ReturnType<typeof createLeaseClient> extends never ? never : Awaited<ReturnType<ReturnType<typeof createLeaseClient>['completeById']>>> =>
    createLeaseClient(origin, () => TOKEN).completeById('lease-1', 'p-1', 'completed', 'executed')

  it('404 + NOT_FOUND → permanent', async () => {
    respond = () => ({ status: 404, body: { error: 'NOT_FOUND' } })
    expect(await call()).toEqual({ kind: 'permanent', reason: 'NOT_FOUND', httpStatus: 404 })
  })

  it('404 + BINDING_MISMATCH → permanent', async () => {
    respond = () => ({ status: 404, body: { error: 'BINDING_MISMATCH' } })
    expect(await call()).toEqual({ kind: 'permanent', reason: 'BINDING_MISMATCH', httpStatus: 404 })
  })

  it('404 + 未知错误码 → 保守重试（5 分钟），不删待办', async () => {
    respond = () => ({ status: 404, body: { error: 'gateway_route_missing' } })
    const outcome = await call()
    expect(outcome).toMatchObject({
      kind: 'retry',
      reason: 'gateway_route_missing',
      httpStatus: 404,
      retryAfterMs: 300_000
    })
  })

  it('400 + invalid_arguments → permanent', async () => {
    respond = () => ({ status: 400, body: { error: 'invalid_arguments' } })
    expect(await call()).toEqual({ kind: 'permanent', reason: 'invalid_arguments', httpStatus: 400 })
  })

  it('400 + 未知错误码 → 保守重试（5 分钟）', async () => {
    respond = () => ({ status: 400, body: { error: 'some_proxy_error' } })
    const outcome = await call()
    expect(outcome).toMatchObject({ kind: 'retry', httpStatus: 400, retryAfterMs: 300_000 })
  })

  it('非 JSON 的 404（网关 HTML）→ 保守重试，不当成 Lease 不存在', async () => {
    // 覆盖 handler：直接写一段 HTML。
    server.removeAllListeners('request')
    server.on('request', (req, res) => {
      received.push({ path: req.url ?? '', body: null, authorization: req.headers.authorization })
      res.statusCode = 404
      res.setHeader('content-type', 'text/html')
      res.end('<html>Not Found</html>')
    })
    const outcome = await call()
    expect(outcome).toMatchObject({
      kind: 'retry',
      reason: 'unrecognized_404',
      httpStatus: 404,
      retryAfterMs: 300_000
    })
  })

  it('3 秒硬超时是**真实**取消：请求被 abort，返回 timeout', async () => {
    // 服务端收到请求后永不响应——只有真实的 AbortController 才能让 fetch 结束。
    server.removeAllListeners('request')
    server.on('request', (req, res) => {
      received.push({ path: req.url ?? '', body: null, authorization: req.headers.authorization })
      void res // 保持连接打开
    })
    const startedAt = Date.now()
    const outcome = await call()
    const elapsed = Date.now() - startedAt
    expect(outcome).toEqual({ kind: 'retry', reason: 'timeout', httpStatus: null })
    // 真实计时：不能是「只创建了 AbortController」的伪测试。
    expect(elapsed).toBeGreaterThanOrEqual(2_900)
    expect(elapsed).toBeLessThan(6_000)
  }, 10_000)

  it('httpOriginOf 的协议映射：ws→http、wss→https、https 原样', () => {
    expect(httpOriginOf('ws://127.0.0.1:3001')).toBe('http://127.0.0.1:3001')
    expect(httpOriginOf('wss://cloud.example.com/')).toBe('https://cloud.example.com')
    expect(httpOriginOf('https://cloud.example.com')).toBe('https://cloud.example.com')
    expect(httpOriginOf('http://127.0.0.1:3011/')).toBe('http://127.0.0.1:3011')
  })

  it('重复 ACK：两次 200 都可正常清理（幂等由 Cloud 保证）', async () => {
    let calls = 0
    respond = () => {
      calls += 1
      // 第二次模拟 Cloud 的幂等返回（仍是 200）
      return { status: 200, body: { ok: true, grant_status: 'active' } }
    }
    const client = createLeaseClient(origin, () => TOKEN)
    expect(await client.completeById('lease-dup', 'p-1', 'completed', 'executed')).toEqual({
      kind: 'delivered'
    })
    expect(await client.completeById('lease-dup', 'p-1', 'completed', 'executed')).toEqual({
      kind: 'delivered'
    })
    expect(calls).toBe(2)
  })
})
