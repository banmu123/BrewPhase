import { beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createHarness, type Harness } from "../helpers/harness.js";
import { accessTokenFor, provisionActiveDevice } from "../helpers/mcp-devices.js";
import { seedClient, seedGrant, seedUser } from "../helpers/oauth-db.js";
import { resetRateLimiter } from "../../src/security/rate-limit.js";
import { DRAIN_GRACE_MS, LEASE_TTL_MS } from "../../src/mcp-leases/service.js";

/**
 * P2-B2B-5.3B.1：Execution Lease 的生命周期与 drain 边界。
 *
 * 全部走**真实路由**（`/device/leases`、`/device/leases/:id/complete`、
 * `/mcp/grants/:id/revoke`）与真实设备凭证；只有 `expires_at_ms` 由用例
 * 直接改库——那是「时间前进」的替身，不是伪造协议字段。
 */

let h: Harness;
let userId: string;
let clientId: string;
let grantId: string;
let deviceToken: string;
let otherDeviceToken: string;
let userToken: string;

const DIGEST = "a".repeat(64);

function issueBody(overrides: Record<string, unknown> = {}) {
  return {
    grant_id: grantId,
    client_id: clientId,
    proposal_id: randomUUID(),
    tool_name: "create_record",
    params_digest: DIGEST,
    grant_epoch: 1,
    ...overrides
  };
}

async function post(path: string, token: string, body: unknown) {
  return await h.app.request(path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body)
  });
}

async function issue(overrides: Record<string, unknown> = {}) {
  const resp = await post("/device/leases", deviceToken, issueBody(overrides));
  return { resp, body: (await resp.json()) as Record<string, unknown> };
}

async function grantRow(): Promise<{ status: string; epoch: number; revoked_at: string | null }> {
  const rows = await h.db.sql<{ status: string; epoch: number; revoked_at: string | null }[]>`
    select status, epoch, revoked_at::text as revoked_at from mcp_grants where id = ${grantId}`;
  return rows[0] as { status: string; epoch: number; revoked_at: string | null };
}

async function leaseRow(leaseId: string) {
  const rows = await h.db.sql<{ status: string; result: string | null; expires_at_ms: string }[]>`
    select status, result, expires_at_ms::text as expires_at_ms
      from mcp_execution_leases where lease_id = ${leaseId}`;
  return rows[0] as { status: string; result: string | null; expires_at_ms: string };
}

async function setExpiry(leaseId: string, expiresAtMs: number): Promise<void> {
  await h.db.sql`update mcp_execution_leases set expires_at_ms = ${expiresAtMs} where lease_id = ${leaseId}`;
}

async function revoke(): Promise<Record<string, unknown>> {
  const resp = await post(`/mcp/grants/${grantId}/revoke`, userToken, {});
  return (await resp.json()) as Record<string, unknown>;
}

beforeEach(async () => {
  resetRateLimiter();
  // 开闸的四个条件必须齐备：Lease 签发与 MCP 写工具共用同一套 Gate。
  h = await createHarness({
    nodeEnv: "staging",
    remoteWriteEnable: "staging-explicit",
    deploymentKind: "staging-isolated",
    stagingBaseUrl: "http://127.0.0.1:3999"
  });
  userId = await seedUser(h.db.sql, "lease-owner");
  clientId = await seedClient(h.db.sql, { clientId: "lease-client" });
  grantId = await seedGrant(h.db.sql, userId, {
    clientId,
    scopes: ["records:create", "records:update", "tags:create", "proposals:read"]
  });
  const device = await provisionActiveDevice(h, await accessTokenFor(h, userId));
  deviceToken = device.deviceToken;
  const other = await provisionActiveDevice(h, await accessTokenFor(h, userId));
  otherDeviceToken = other.deviceToken;
  userToken = await accessTokenFor(h, userId);
});

describe("Execution Lease 签发", () => {
  it("正常签发：字段全部来自服务端上下文，TTL 为候选值", async () => {
    const { resp, body } = await issue();
    expect(resp.status).toBe(200);
    expect(body.grant_id).toBe(grantId);
    expect(body.client_id).toBe(clientId);
    expect(body.grant_epoch).toBe(1);
    expect(body.audience).toBe("brewphase-desktop");
    expect(body.params_digest).toBe(DIGEST);
    const ttl = Number(body.expires_at_ms) - Number(body.issued_at_ms);
    expect(ttl).toBe(LEASE_TTL_MS);
  });

  it("同一 Proposal 第二次签发被拒（LEASE_IN_FLIGHT）", async () => {
    const proposalId = randomUUID();
    expect((await issue({ proposal_id: proposalId })).resp.status).toBe(200);
    const second = await issue({ proposal_id: proposalId });
    expect(second.resp.status).toBe(403);
    expect(second.body.error).toBe("LEASE_IN_FLIGHT");
  });

  it("epoch / client / scope / 归属不符一律拒绝", async () => {
    expect((await issue({ grant_epoch: 2 })).body.error).toBe("EPOCH_MISMATCH");
    expect((await issue({ client_id: "someone-else" })).body.error).toBe("BINDING_MISMATCH");
    expect((await issue({ tool_name: "create_tag" })).resp.status).toBe(200); // tags:create 已授
    const readOnly = await seedGrant(h.db.sql, userId, { clientId: "read-only", scopes: ["records:read"] });
    const denied = await issue({ grant_id: readOnly, client_id: "read-only" });
    expect(denied.body.error).toBe("SCOPE_DENIED");
  });

  it("另一个用户的设备拿不到这条 Grant；同一用户的第二台设备可以（各自一条 Lease）", async () => {
    const strangerId = await seedUser(h.db.sql, "lease-stranger");
    const strangerToken = (await provisionActiveDevice(h, await accessTokenFor(h, strangerId))).deviceToken;
    const stranger = await h.app.request("/device/leases", {
      method: "POST",
      headers: { authorization: `Bearer ${strangerToken}`, "content-type": "application/json" },
      body: JSON.stringify(issueBody())
    });
    expect(stranger.status).toBe(403);
    expect(((await stranger.json()) as { error: string }).error).toBe("GRANT_NOT_FOUND");

    // 同一用户的第二台 Mac：Grant 属于用户而不是某台设备，允许各自签，
    // 但 device_id 绑定到各自设备，且同一 Proposal 只能有一条在途。
    const sameUser = await h.app.request("/device/leases", {
      method: "POST",
      headers: { authorization: `Bearer ${otherDeviceToken}`, "content-type": "application/json" },
      body: JSON.stringify(issueBody({ proposal_id: randomUUID() }))
    });
    expect(sameUser.status).toBe(200);
    const body = (await sameUser.json()) as { device_id: string };
    const rows = await h.db.sql<{ n: string; device_id: string }[]>`
      select count(*)::text as n, min(device_id::text) as device_id from mcp_execution_leases`;
    expect(rows[0]?.n).toBe("1");
    expect(body.device_id).toBe(rows[0]?.device_id);
  });
});

describe("drain 安全窗口", () => {
  it("有在途 Lease 时撤销停在 revoking，不谎报 revoked", async () => {
    const { body } = await issue();
    const leaseId = String(body.lease_id);
    const revoked = await revoke();
    expect(revoked.status).toBe("revoking");
    expect((await grantRow()).status).toBe("revoking");
    expect((await leaseRow(leaseId)).status).toBe("issued");
  });

  it("过了 TTL 但仍在 grace 内：保持 revoking（这是本阶段的核心修复）", async () => {
    const { body } = await issue();
    const leaseId = String(body.lease_id);
    await revoke();
    // 刚过 TTL 1 秒：旧实现会在这一刻把 Lease 判死并置 revoked。
    await setExpiry(leaseId, Date.now() - 1_000);

    const resp = await h.app.request(`/device/grants/${grantId}/status`, {
      headers: { authorization: `Bearer ${deviceToken}` }
    });
    const status = (await resp.json()) as { status: string; outstanding: number };
    expect(status.status).toBe("revoking");
    expect(status.outstanding).toBe(1);
    expect((await grantRow()).status).toBe("revoking");
  });

  it("过了 TTL + grace 才物化 expired 并完成撤销", async () => {
    const { body } = await issue();
    const leaseId = String(body.lease_id);
    await revoke();
    await setExpiry(leaseId, Date.now() - DRAIN_GRACE_MS - 1_000);

    const resp = await h.app.request(`/device/grants/${grantId}/status`, {
      headers: { authorization: `Bearer ${deviceToken}` }
    });
    const status = (await resp.json()) as { status: string; outstanding: number };
    expect(status.status).toBe("revoked");
    expect(status.outstanding).toBe(0);
    expect((await leaseRow(leaseId)).status).toBe("expired");
    expect((await grantRow()).status).toBe("revoked");
  });

  it("撤销完成后不能再签出新 Lease", async () => {
    const { body } = await issue();
    await setExpiry(String(body.lease_id), Date.now() - DRAIN_GRACE_MS - 1_000);
    expect((await revoke()).status).toBe("revoked");
    const again = await issue({ proposal_id: randomUUID() });
    expect(again.resp.status).toBe(403);
    expect(again.body.error).toBe("GRANT_NOT_ACTIVE");
  });
});

describe("完成 ACK", () => {
  it("ACK 把 Lease 落终态并立即推进撤销", async () => {
    const { body } = await issue();
    const leaseId = String(body.lease_id);
    await revoke();
    const ack = await post(`/device/leases/${leaseId}/complete`, deviceToken, {
      result: "completed",
      operation_status: "executed",
      proposal_id: body.proposal_id
    });
    expect(ack.status).toBe(200);
    const ackBody = (await ack.json()) as { grant_status: string };
    expect(ackBody.grant_status).toBe("revoked");
    expect((await leaseRow(leaseId)).status).toBe("completed");
    expect((await grantRow()).status).toBe("revoked");
  });

  it("重复 ACK 幂等：不重写结果、不改变 Grant 终态", async () => {
    const { body } = await issue();
    const leaseId = String(body.lease_id);
    const first = await post(`/device/leases/${leaseId}/complete`, deviceToken, {
      result: "completed",
      operation_status: "executed",
      proposal_id: body.proposal_id
    });
    expect(first.status).toBe(200);
    const second = await post(`/device/leases/${leaseId}/complete`, deviceToken, {
      result: "aborted",
      operation_status: "failed",
      proposal_id: body.proposal_id
    });
    expect(second.status).toBe(200);
    const row = await leaseRow(leaseId);
    expect(row.status).toBe("completed");
    expect(row.result).toBe("executed");
  });

  it("别的设备 / 别的 Proposal / 不存在的 Lease 都拒绝", async () => {
    const { body } = await issue();
    const leaseId = String(body.lease_id);
    const foreign = await post(`/device/leases/${leaseId}/complete`, otherDeviceToken, {
      result: "completed",
      operation_status: "executed",
      proposal_id: body.proposal_id
    });
    expect(foreign.status).toBe(404);
    const wrongProposal = await post(`/device/leases/${leaseId}/complete`, deviceToken, {
      result: "completed",
      operation_status: "executed",
      proposal_id: randomUUID()
    });
    expect(wrongProposal.status).toBe(404);
    expect(((await wrongProposal.json()) as { error: string }).error).toBe("BINDING_MISMATCH");
    const missing = await post(`/device/leases/${randomUUID()}/complete`, deviceToken, {
      result: "completed",
      operation_status: "executed",
      proposal_id: body.proposal_id
    });
    expect(missing.status).toBe(404);
    // 伪造没有改动任何状态
    expect((await leaseRow(leaseId)).status).toBe("issued");
  });
});

describe("Kill Switch 与 Lease", () => {
  it("关闸时拒绝签发新 Lease（旧 Lease 不受影响——如实记录）", async () => {
    h = await createHarness({
      nodeEnv: "staging",
      remoteWriteEnable: "staging-explicit",
      deploymentKind: "staging-isolated",
      stagingBaseUrl: "http://127.0.0.1:3999",
      remoteWriteKillSwitch: "1"
    });
    userId = await seedUser(h.db.sql, "lease-owner-ks");
    clientId = await seedClient(h.db.sql, { clientId: "lease-client-ks" });
    grantId = await seedGrant(h.db.sql, userId, { clientId, scopes: ["records:create"] });
    const device = await provisionActiveDevice(h, await accessTokenFor(h, userId));
    deviceToken = device.deviceToken;

    const { resp, body } = await issue();
    expect(resp.status).toBe(403);
    expect(body.error).toBe("WRITE_DISABLED");
  });
});
