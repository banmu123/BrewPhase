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

export type LeaseFailure = 'OFFLINE' | 'INVALID' | 'REVOKING' | 'EPOCH_MISMATCH' | 'BINDING_MISMATCH' | 'EXPIRED'

export type LeaseClient = {
  acquire(context: LeaseContext): Promise<{ ok: true; lease: ExecutionLease } | { ok: false; code: LeaseFailure }>
  complete(lease: ExecutionLease, result: 'completed' | 'aborted', operationStatus: string): Promise<void>
  status(grantId: string): Promise<{ status: string; outstanding: number } | null>
}

export function createLeaseClient(origin: string, deviceToken: () => string | null): LeaseClient {
  const base = origin.replace(/\/$/, '')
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
