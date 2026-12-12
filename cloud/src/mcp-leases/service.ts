import { and, eq, isNull, sql } from "drizzle-orm";
import type { AppContext } from "../context.js";
import { mcpExecutionLeases, mcpGrants, mcpRemoteWriteControl } from "../db/schema.js";
import { randomUUID } from "node:crypto";
import { evaluateRemoteWriteGate } from "../mcp-http/write-gate.js";

/**
 * P2-B2B-5.3B：Execution Lease 的权威状态全部在 PostgreSQL。
 * 签发与撤销共用 `mcp_grants` 的 FOR UPDATE 行锁，二者有明确顺序；
 * 进程重启不丢状态，因为没有任何内存版「在途表」。
 */

export const LEASE_TTL_MS = 8_000; // 候选值：覆盖 WSS 往返 + 本地同步事务 + 余量

/**
 * P2-B2B-5.3B.1：Lease 到期 ≠ 已经不可能写入。
 *
 * Desktop 在事务内、COMMIT 之前要求「距到期还有 COMMIT 余量」，所以
 * `expires_at_ms` 之后本机不会再提交。但两台机器的时钟不可能完全一致，
 * `expires_at_ms` 又是 Cloud 用自己的时钟算出来的，因此：
 *
 *   可证明安全 = now > expires_at_ms + 执行预算 + 时钟偏差容忍
 *
 * `EXECUTION_BUDGET_MS` 取实测「业务 SQL → COMMIT」最大值再留一个量级；
 * `CLOCK_SKEW_TOLERANCE_MS` 是两端时钟偏差的容忍上限。
 *
 * **drain 只能在这个点之后把 Lease 当作已死**。少一天都不行：提前一天，
 * 就出现「用户看到 revoked、业务却仍然落盘」的窗口。
 */
export const EXECUTION_BUDGET_MS = 1_000;

export const CLOCK_SKEW_TOLERANCE_MS = 2_000;
export const DRAIN_GRACE_MS = EXECUTION_BUDGET_MS + CLOCK_SKEW_TOLERANCE_MS;

/** 一条 Lease 是否已经**不可能**再产生业务提交。 */
function isLeaseDead(now: number) {
  return sql`${mcpExecutionLeases.expiresAtMs} + ${DRAIN_GRACE_MS} <= ${now}`;
}

const TOOL_SCOPE: Record<string, string> = {
  create_record: "records:create",
  create_tag: "tags:create",
  update_record: "records:update"
};

export interface LeaseRequest {
  grantId: string;
  clientId: string;
  proposalId: string;
  toolName: string;
  paramsDigest: string;
  grantEpoch: number;
}

export type LeaseIssueResult =
  | { ok: true; lease: Record<string, unknown> }
  | { ok: false; code: "GRANT_NOT_FOUND" | "GRANT_NOT_ACTIVE" | "EPOCH_MISMATCH" | "BINDING_MISMATCH" | "SCOPE_DENIED" | "LEASE_IN_FLIGHT" | "WRITE_DISABLED" };

export async function issueLease(
  ctx: AppContext,
  device: { id: string; userId: string },
  input: LeaseRequest
): Promise<LeaseIssueResult> {
  // Kill Switch / Write Gate 对 Lease 签发同样是硬拒绝（不靠旧的本地快照）。
  const gateInput = {
    NODE_ENV: ctx.env.nodeEnv,
    BASE_URL: ctx.env.baseUrl,
    BREWPHASE_REMOTE_WRITE_ENABLE: ctx.env.remoteWriteEnable,
    BREWPHASE_DEPLOYMENT_KIND: ctx.env.deploymentKind,
    BREWPHASE_STAGING_BASE_URL: ctx.env.stagingBaseUrl,
    BREWPHASE_REMOTE_WRITE_KILL_SWITCH: ctx.env.remoteWriteKillSwitch
  };
  if (!evaluateRemoteWriteGate(gateInput).enabled) return { ok: false, code: "WRITE_DISABLED" };
  const now = Date.now();
  return ctx.db.db.transaction(async (tx) => {
    /**
     * P2-B2B-5.3C：**先锁住 control 行**，再锁 grant 行。
     *
     * 这把锁与 `activateKillSwitch` / `settleControl` 是同一行，因此
     * 「激活」与「签发」被数据库串行化：激活事务提交之后开始的签发一定读到
     * draining，必然被拒；在此之前的签发已经提交，会被 drain 统计到。
     *
     * 锁顺序固定为 control → grant。撤销路径只拿 grant、激活路径只拿 control、
     * 完成路径拿 lease → grant，均不反向持锁，故无环。
     */
    const control = await tx
      .select({ status: mcpRemoteWriteControl.status })
      .from(mcpRemoteWriteControl)
      .where(eq(mcpRemoteWriteControl.scope, "global"))
      .for("update")
      .limit(1);
    if ((control[0]?.status ?? "disabled") !== "enabled") {
      return { ok: false, code: "WRITE_DISABLED" };
    }
    // 与 Grant Revoke 共用同一把行锁：谁先拿到谁先定序。
    const rows = await tx
      .select()
      .from(mcpGrants)
      .where(and(eq(mcpGrants.id, input.grantId), eq(mcpGrants.userId, device.userId)))
      .for("update")
      .limit(1);
    const grant = rows[0];
    if (!grant) return { ok: false, code: "GRANT_NOT_FOUND" };
    if (grant.status !== "active" || grant.revokedAt !== null) {
      return { ok: false, code: "GRANT_NOT_ACTIVE" };
    }
    if (grant.epoch !== input.grantEpoch) return { ok: false, code: "EPOCH_MISMATCH" };
    if (grant.clientId !== input.clientId) return { ok: false, code: "BINDING_MISMATCH" };
    const scope = TOOL_SCOPE[input.toolName];
    if (!scope || !grant.scopes.includes(scope)) return { ok: false, code: "SCOPE_DENIED" };

    // 先把**已过安全窗口**的 Lease 物化，再检查同 Proposal 在途（部分唯一索引兜底）。
    // 必须用 grace 判定：仍在 grace 内的 Lease 可能还有一笔事务在跑，
    // 提前物化会允许为同一个 Proposal 再签一条，等于开了双执行的口子。
    await tx
      .update(mcpExecutionLeases)
      .set({ status: "expired" })
      .where(and(eq(mcpExecutionLeases.status, "issued"), isLeaseDead(now)));
    const outstanding = await tx
      .select({ id: mcpExecutionLeases.leaseId })
      .from(mcpExecutionLeases)
      .where(
        and(
          eq(mcpExecutionLeases.proposalId, input.proposalId),
          eq(mcpExecutionLeases.status, "issued")
        )
      )
      .limit(1);
    if (outstanding.length > 0) return { ok: false, code: "LEASE_IN_FLIGHT" };

    const leaseId = randomUUID();
    const expiresAtMs = now + LEASE_TTL_MS;
    await tx.insert(mcpExecutionLeases).values({
      leaseId,
      grantId: grant.id,
      clientId: grant.clientId,
      deviceId: device.id,
      userId: device.userId,
      proposalId: input.proposalId,
      toolName: input.toolName,
      paramsDigest: input.paramsDigest,
      grantEpoch: grant.epoch,
      status: "issued",
      issuedAtMs: now,
      expiresAtMs
    });
    return {
      ok: true,
      lease: {
        lease_id: leaseId,
        grant_id: grant.id,
        client_id: grant.clientId,
        device_id: device.id,
        user_id: device.userId,
        proposal_id: input.proposalId,
        tool_name: input.toolName,
        params_digest: input.paramsDigest,
        grant_epoch: grant.epoch,
        issued_at_ms: now,
        expires_at_ms: expiresAtMs,
        issuer: ctx.env.baseUrl,
        audience: "brewphase-desktop"
      }
    };
  });
}

export async function completeLease(
  ctx: AppContext,
  device: { id: string; userId: string },
  leaseId: string,
  result: { status: "completed" | "aborted"; operationStatus: string; proposalId: string }
): Promise<{ ok: boolean; code?: string; grantStatus?: string; leaseStatus?: string }> {
  return ctx.db.db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(mcpExecutionLeases)
      .where(eq(mcpExecutionLeases.leaseId, leaseId))
      .for("update")
      .limit(1);
    const lease = rows[0];
    if (!lease || lease.deviceId !== device.id || lease.userId !== device.userId) {
      return { ok: false, code: "NOT_FOUND" };
    }
    if (lease.proposalId !== result.proposalId) return { ok: false, code: "BINDING_MISMATCH" };
    if (lease.status !== "issued") {
      // 重复 ACK 幂等：终态不改。但仍然推进一次 drain——否则一条迟到的
      // ACK 会把 Grant 卡在 revoking，直到下一个不相干的请求到来。
      const settled = await drainGrant(tx, lease.grantId, Date.now());
      return { ok: true, grantStatus: settled, leaseStatus: lease.status };
    }
    await tx
      .update(mcpExecutionLeases)
      .set({
        status: result.status,
        result: result.operationStatus,
        completedAtMs: Date.now()
      })
      .where(eq(mcpExecutionLeases.leaseId, leaseId));
    const final = await drainGrant(tx, lease.grantId);
    return { ok: true, grantStatus: final };
  });
}

type Tx = Parameters<Parameters<AppContext["db"]["db"]["transaction"]>[0]>[0];

export async function drainGrant(tx: Tx, grantId: string, now = Date.now()): Promise<string> {
  const rows = await tx
    .select({ status: mcpGrants.status })
    .from(mcpGrants)
    .where(eq(mcpGrants.id, grantId))
    .for("update")
    .limit(1);
  const grant = rows[0];
  if (!grant) return "not_found";
  // 只有「仍在 issued 且还没过安全窗口」的 Lease 才算在途。
  // 过了 grace 的 issued 行不再计数——它已经不可能再提交。
  const outstanding = await tx
    .select({ id: mcpExecutionLeases.leaseId })
    .from(mcpExecutionLeases)
    .where(
      and(
        eq(mcpExecutionLeases.grantId, grantId),
        eq(mcpExecutionLeases.status, "issued"),
        sql`${mcpExecutionLeases.expiresAtMs} + ${DRAIN_GRACE_MS} > ${now}`
      )
    )
    .limit(1);
  if (grant.status === "revoking" && outstanding.length === 0) {
    await tx.update(mcpGrants).set({ status: "revoked" }).where(eq(mcpGrants.id, grantId));
    return "revoked";
  }
  return grant.status;
}

/** 到期物化 + 排空；每次 Lease 路由/撤销请求都调用，Cloud 重启后第一次请求也会收敛。 */
export async function sweepExpired(ctx: AppContext): Promise<void> {
  await ctx.db.db.transaction(async (tx) => {
    const now = Date.now();
    await tx
      .update(mcpExecutionLeases)
      .set({ status: "expired" })
      .where(and(eq(mcpExecutionLeases.status, "issued"), isLeaseDead(now)));
    const revoking = await tx
      .select({ id: mcpGrants.id })
      .from(mcpGrants)
      .where(eq(mcpGrants.status, "revoking"));
    for (const row of revoking) await drainGrant(tx, row.id, now);
  });
}

export async function grantStatus(
  ctx: AppContext,
  device: { userId: string },
  grantId: string
): Promise<{ status: string; outstanding: number; now: number } | null> {
  const rows = await ctx.db.db
    .select({ status: mcpGrants.status, id: mcpGrants.id })
    .from(mcpGrants)
    .where(and(eq(mcpGrants.id, grantId), eq(mcpGrants.userId, device.userId)))
    .limit(1);
  const grant = rows[0];
  if (!grant) return null;
  const now = Date.now();
  const outstanding = await ctx.db.db
    .select({ id: mcpExecutionLeases.leaseId })
    .from(mcpExecutionLeases)
    .where(
      and(
        eq(mcpExecutionLeases.grantId, grant.id),
        eq(mcpExecutionLeases.status, "issued"),
        sql`${mcpExecutionLeases.expiresAtMs} + ${DRAIN_GRACE_MS} > ${now}`
      )
    );
  return { status: grant.status, outstanding: outstanding.length, now };
}
