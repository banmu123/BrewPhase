/**
 * 测试专用 Lease 工厂（P2-B2B-5.3B）。
 * 生产路径没有这个入口：真正的 Lease 只能来自 Cloud /device/leases。
 */
import type { Db } from '../../src/main/database/client'
import { getProposal } from '../../src/main/database/repositories/mcp-write-operations'
import type { ExecutionLease } from '../../src/main/remote/lease-client'

export function testLease(
  db: Db,
  proposalId: string,
  deviceId: string,
  overrides: Partial<ExecutionLease> = {}
): ExecutionLease {
  const row = getProposal(db, proposalId)
  if (!row) throw new Error(`testLease: proposal ${proposalId} not found`)
  const now = Date.now()
  return {
    lease_id: `test-lease-${proposalId}`,
    grant_id: row.grantId,
    client_id: row.clientId,
    device_id: deviceId,
    // 与 RemoteWriteService 的默认绑定保持一致：测试服务未注入真实 Cloud
    // 身份时，只有这两个「空」值能通过；任何真实 Lease 都会被拒。
    user_id: '',
    proposal_id: proposalId,
    tool_name: row.toolName,
    params_digest: row.paramsDigest,
    grant_epoch: 1,
    issued_at_ms: now,
    expires_at_ms: now + 8_000,
    issuer: '',
    audience: 'brewphase-desktop',
    ...overrides
  }
}
