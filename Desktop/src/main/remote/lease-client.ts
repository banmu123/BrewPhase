/**
 * P2-B2B-5.3B：Cloud 在线执行 Lease 的 Desktop 端客户端。
 *
 * 只走已认证的 device_token HTTPS 通道；不新增 MCP Tool，不暴露给 AI。
 * Lease 的「来源真实性」由这条绑定设备身份的 TLS/HTTPS 通道保证：
 * 响应只能由持有该 device_token 对应身份的 Cloud 端点签发，且 issuer
 * 必须与本进程配置的 cloudOrigin 逐字符一致（由 RemoteWriteService 复核）。
 */
export type ExecutionLease = {
  lease_id: string
  grant_id: string
  client_id: string
  device_id: string
  user_id: string
  proposal_id: string
  tool_name: string
  params_digest: string
  grant_epoch: number
  issued_at_ms: number
  expires_at_ms: number
  issuer: string
  audience: string
}

export type LeaseContext = {
  grantId: string
  clientId: string
  proposalId: string
  toolName: string
  paramsDigest: string
  grantEpoch: number
}

/** 单次 ACK 的硬超时。Worker 串行发送，不能让一条请求挂住整个队列。 */
const ACK_TIMEOUT_MS = 3_000

/**
 * 无法识别的 4xx 的最小重试间隔（5 分钟）。
 *
 * 这类响应通常意味着部署/契约错配（网关插了一个 HTML 404、请求体字段被
 * 代理改写等）。既不能删待办（会永久丢失完成确认），也不该按秒级退避
 * 反复打——明确的长间隔 + 可诊断的 `last_error` 才是正确处置。
 */
const UNRECOGNIZED_RETRY_MS = 300_000

export type LeaseFailure = 'OFFLINE' | 'INVALID' | 'REVOKING' | 'EPOCH_MISMATCH' | 'BINDING_MISMATCH' | 'EXPIRED'

/**
 * 一次 completion ACK 的结构化结果（P2-B2B-5.6）。
 *
 * 与 `complete()` 的区别：那个是「发了就算」的火忘式调用，返回值是 void；
 * Outbox Worker 必须知道**该不该删掉这条待办**，所以需要三分类：
 *
 * - `delivered`：Cloud 已确认（200，含幂等的「已是终态」）；
 * - `retry`：不确定或暂时性失败（网络、超时、401/403、5xx）→ 保留并退避；
 * - `permanent`：Cloud 明确说这条 ACK 永远不会被接受（404 NOT_FOUND /
 *   BINDING_MISMATCH、400 参数不合法）→ 保留行以便诊断，不再重试。
 *
 * **任何 4xx 都不默认算成功**：只有 2xx 才是 delivered。
 */
export type LeaseCompleteOutcome =
  | { kind: 'delivered' }
  | {
      kind: 'retry'
      reason: string
      httpStatus: number | null
      /**
       * 发送方指定「至少等这么久再试」。用于**无法识别**的 4xx：
       * 既不能当成功删掉，也不该按秒级退避快速重试——那会把一个配置错误
       * 变成持续打 Cloud 的循环。未指定时由 Worker 按指数退避。
       */
      retryAfterMs?: number
    }
  | { kind: 'permanent'; reason: string; httpStatus: number | null }

export type LeaseClient = {
  acquire(context: LeaseContext): Promise<{ ok: true; lease: ExecutionLease } | { ok: false; code: LeaseFailure }>
  complete(lease: ExecutionLease, result: 'completed' | 'aborted', operationStatus: string): Promise<void>
  /** Outbox Worker 专用：按 lease_id 发送，带超时与结构化结果。 */
  completeById(
    leaseId: string,
    proposalId: string,
    result: 'completed' | 'aborted',
    operationStatus: string,
    /** Worker 的取消信号：暂停/门禁收紧时用它真正中止请求。 */
    signal?: AbortSignal
  ): Promise<LeaseCompleteOutcome>
  status(grantId: string): Promise<{ status: string; outstanding: number } | null>
}

/**
 * 把连接用的 origin 归一化成 HTTPS 语义。
 *
 * 为什么需要：`cloudOrigin` 是**链接**（WSS）与 **API**（HTTPS）共用的一个值，
 * 在 Desktop 内部有时以 `ws://` / `wss://` 形态出现（测试与部分配置）。
 * `fetch` 只认 http(s)，直接把 `ws://` 传进去会抛 `unknown scheme`——
 * 表现为 ACK 永远 `retry network`，而日志里看不出原因。
 *
 * 生产两者同主机同端口，`ws→http` / `wss→https` 是安全且等价的映射。
 */
export function httpOriginOf(origin: string): string {
  const trimmed = origin.replace(/\/$/, '')
  if (trimmed.startsWith('wss://')) return `https://${trimmed.slice('wss://'.length)}`
  if (trimmed.startsWith('ws://')) return `http://${trimmed.slice('ws://'.length)}`
  return trimmed
}

export function createLeaseClient(origin: string, deviceToken: () => string | null): LeaseClient {
  const base = httpOriginOf(origin)
  const authHeaders = (): Record<string, string> => {
    const token = deviceToken()
    if (!token) return {}
    return { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  }

  const statusOf = (http: number, body: Record<string, unknown>): LeaseFailure => {
    if (http === 403) {
      const code = String(body.error ?? '')
      if (code === 'GRANT_NOT_ACTIVE' || code === 'WRITE_DISABLED') return 'REVOKING'
      if (code === 'EPOCH_MISMATCH') return 'EPOCH_MISMATCH'
      if (code === 'LEASE_IN_FLIGHT') return 'INVALID'
      return 'BINDING_MISMATCH'
    }
    return http >= 500 || http === 0 ? 'OFFLINE' : 'INVALID'
  }

  return {
    async acquire(context) {
      if (!deviceToken()) return { ok: false, code: 'OFFLINE' }
      try {
        const res = await fetch(`${base}/device/leases`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            grant_id: context.grantId,
            client_id: context.clientId,
            proposal_id: context.proposalId,
            tool_name: context.toolName,
            params_digest: context.paramsDigest,
            grant_epoch: context.grantEpoch
          })
        })
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
        if (!res.ok) return { ok: false, code: statusOf(res.status, body) }
        const lease = body as ExecutionLease
        if (lease.expires_at_ms <= Date.now()) return { ok: false, code: 'EXPIRED' }
        return { ok: true, lease }
      } catch {
        return { ok: false, code: 'OFFLINE' }
      }
    },
    async complete(lease, result, operationStatus) {
      if (!deviceToken()) return
      try {
        await fetch(`${base}/device/leases/${encodeURIComponent(lease.lease_id)}/complete`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ result, operation_status: operationStatus, proposal_id: lease.proposal_id })
        })
      } catch {
        /* ACK 丢失由 Cloud 的 Lease 到期排空负责，不重放业务 */
      }
    },
    async completeById(leaseId, proposalId, result, operationStatus, outerSignal) {
      if (!deviceToken()) return { kind: 'retry', reason: 'no_credentials', httpStatus: null }
      // 两层取消：本层的 3s 硬超时（防一条请求挂住整个队列），
      // 以及 Worker 的暂停信号（门禁收紧时立刻停手）。
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), ACK_TIMEOUT_MS)
      const onOuterAbort = (): void => controller.abort()
      if (outerSignal) {
        if (outerSignal.aborted) controller.abort()
        else outerSignal.addEventListener('abort', onOuterAbort, { once: true })
      }
      try {
        const res = await fetch(`${base}/device/leases/${encodeURIComponent(leaseId)}/complete`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ result, operation_status: operationStatus, proposal_id: proposalId }),
          signal: controller.signal
        })
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
        if (res.ok) return { kind: 'delivered' }
        // 只认 Cloud 明确定义的业务错误码（见 cloud/src/mcp-leases/routes.ts）。
        // 缺 body.error（例如网关返回的 HTML 404）一律按「无法识别」处理，
        // **不能**因为状态码是 404 就断言「这条 Lease 不存在」。
        const code = typeof body.error === 'string' ? body.error : null

        if (res.status === 401) {
          return { kind: 'retry', reason: code ?? 'invalid_token', httpStatus: 401 }
        }
        if (res.status === 403) {
          return { kind: 'retry', reason: code ?? 'forbidden', httpStatus: 403 }
        }
        if (res.status === 404) {
          if (code === 'NOT_FOUND' || code === 'BINDING_MISMATCH') {
            return { kind: 'permanent', reason: code, httpStatus: 404 }
          }
          return {
            kind: 'retry',
            reason: code ?? 'unrecognized_404',
            httpStatus: 404,
            retryAfterMs: UNRECOGNIZED_RETRY_MS
          }
        }
        if (res.status === 400) {
          if (code === 'invalid_arguments') {
            return { kind: 'permanent', reason: code, httpStatus: 400 }
          }
          return {
            kind: 'retry',
            reason: code ?? 'unrecognized_400',
            httpStatus: 400,
            retryAfterMs: UNRECOGNIZED_RETRY_MS
          }
        }
        // 其余（5xx 等）：暂时性，保留重试，走 Worker 的指数退避。
        return {
          kind: 'retry',
          reason: code ?? `HTTP_${res.status}`,
          httpStatus: res.status
        }
      } catch (error) {
        const aborted = error instanceof Error && error.name === 'AbortError'
        return { kind: 'retry', reason: aborted ? 'timeout' : 'network', httpStatus: null }
      } finally {
        clearTimeout(timer)
        outerSignal?.removeEventListener('abort', onOuterAbort)
      }
    },
    async status(grantId) {
      if (!deviceToken()) return null
      try {
        const res = await fetch(`${base}/device/grants/${encodeURIComponent(grantId)}/status`, {
          headers: authHeaders()
        })
        if (!res.ok) return null
        return (await res.json()) as { status: string; outstanding: number }
      } catch {
        return null
      }
    }
  }
}
