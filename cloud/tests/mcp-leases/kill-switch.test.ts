import { beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createHarness, type Harness } from "../helpers/harness.js";
import { accessTokenFor, provisionActiveDevice } from "../helpers/mcp-devices.js";
import { seedClient, seedGrant, seedSession, seedUser } from "../helpers/oauth-db.js";
import { resetRateLimiter } from "../../src/security/rate-limit.js";
import { signMcpAccessToken } from "../../src/mcp-oauth/tokens.js";
import { mcpResourceFor } from "../../src/mcp-oauth/constants.js";
import { DRAIN_GRACE_MS } from "../../src/mcp-leases/service.js";

/**
 * P2-B2B-5.3C：Kill Switch 的持久化状态机与 drain。
 *
 * 全部走真实路由：
 * - `POST /internal/remote-write/kill-switch`（运维令牌）
 * - `GET  /device/remote-write/status`（设备令牌）
 * - `POST /device/leases`（设备令牌）
 * - `POST /mcp`（MCP access token）
 * 只有 `expires_at_ms` 由用例直接改库——那是「时间前进」的替身。
 */

const OPERATOR = "op-token-0123456789abcdef";
let h: Harness;
let userId: string;
let clientId: string;
let grantId: string;
let deviceToken: string;
let userToken: string;
let mcpToken: string;

function opts(extra: Record<string, unknown> = {}) {
  return {
    nodeEnv: "staging" as const,
    remoteWriteEnable: "staging-explicit",
    deploymentKind: "staging-isolated",
    stagingBaseUrl: "http://127.0.0.1:3999",
    operatorToken: OPERATOR,
    ...extra
  };
}

async function issue(proposalId = randomUUID()) {
  const resp = await h.app.request("/device/leases", {
    method: "POST",
    headers: { authorization: `Bearer ${deviceToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      grant_id: grantId,
      client_id: clientId,
      proposal_id: proposalId,
      tool_name: "create_record",
      params_digest: "a".repeat(64),
      grant_epoch: 1
    })
  });
  return { resp, body: (await resp.json()) as Record<string, unknown> };
}

async function activate() {
  const resp = await h.app.request("/internal/remote-write/kill-switch", {
    method: "POST",
    headers: { "x-operator-token": OPERATOR, "content-type": "application/json" },
    body: JSON.stringify({ reason: "test" })
  });
  return { resp, body: (await resp.json()) as Record<string, unknown> };
}

async function status() {
  const resp = await h.app.request("/internal/remote-write/status", {
    headers: { "x-operator-token": OPERATOR }
  });
  return (await resp.json()) as Record<string, unknown>;
}

async function setExpiry(leaseId: string, ms: number) {
  await h.db.sql`update mcp_execution_leases set expires_at_ms = ${ms} where lease_id = ${leaseId}`;
}

async function outstandingInDb(now: number): Promise<number> {
  const rows = await h.db.sql<{ n: string }[]>`
    select count(*)::text as n from mcp_execution_leases
     where status = 'issued' and expires_at_ms + ${DRAIN_GRACE_MS} > ${now}`;
  return Number(rows[0]?.n ?? 0);
}

beforeEach(async () => {
  resetRateLimiter();
  h = await createHarness(opts());
  userId = await seedUser(h.db.sql, "ks-owner");
  clientId = await seedClient(h.db.sql, { clientId: "ks-client" });
  grantId = await seedGrant(h.db.sql, userId, {
    clientId,
    scopes: ["records:create", "proposals:read"]
  });
  deviceToken = (await provisionActiveDevice(h, await accessTokenFor(h, userId))).deviceToken;
  userToken = await accessTokenFor(h, userId);
  const sessionId = await seedSession(h.db.sql, {
    userId,
    grantId,
    clientId,
    issuedScope: ["records:create", "proposals:read"]
  });
  // seedGrant/seedSession 的 resource 是固定的另一种部署值；本用例的 issuer/resource 是 3999。
  const resource = mcpResourceFor(h.env.baseUrl);
  await h.db.sql`update mcp_grants set resource = ${resource} where id = ${grantId}`;
  await h.db.sql`update mcp_sessions set resource = ${resource} where id = ${sessionId}`;
  mcpToken = await signMcpAccessToken(
    h.ctx.keyRing,
    { userId, sessionId, clientId, scope: ["records:create", "proposals:read"] },
    { issuer: h.env.baseUrl, resource: mcpResourceFor(h.env.baseUrl), ttlSeconds: 900 }
  );
});

describe("状态机", () => {
  it("激活：enabled → draining，generation+1；无在途则立即收敛 disabled", async () => {
    const first = await activate();
    expect(first.resp.status).toBe(200);
    expect(first.body.activated).toBe(true);
    // 激活响应必须停在 draining，不能提前宣称 disabled。
    expect(first.body.status).toBe("draining");
    expect(first.body.generation).toBe(2);
    expect(first.body.outstanding).toBe(0);
    // 没有在途 Lease：下一次 status 才能收敛到 disabled。
    const settled = await status();
    expect(settled.status).toBe("disabled");
    expect(settled.drainedAtMs).toBeTypeOf("number");
  });

  it("重复激活幂等：generation 不再增长，原因不被覆盖", async () => {
    await activate();
    const second = await activate();
    expect(second.body.status).toBe("draining");
    expect(second.body.generation).toBe(2);
    expect(second.body.reason).toBe("test");
  });

  it("draining 时不能重新启用；只有 disabled 能 enable 且 generation+1", async () => {
    const issued = await issue();
    expect(issued.resp.status).toBe(200);
    await activate();
    const early = await h.app.request("/internal/remote-write/enable", {
      method: "POST",
      headers: { "x-operator-token": OPERATOR, "content-type": "application/json" },
      body: "{}"
    });
    expect(early.status).toBe(409);
    expect(((await early.json()) as { error: string }).error).toBe("NOT_DISABLED");

    await setExpiry(String(issued.body.lease_id), Date.now() - DRAIN_GRACE_MS - 1_000);
    expect((await status()).status).toBe("disabled");

    const enabled = await h.app.request("/internal/remote-write/enable", {
      method: "POST",
      headers: { "x-operator-token": OPERATOR, "content-type": "application/json" },
      body: "{}"
    });
    expect(enabled.status).toBe(200);
    const body = (await enabled.json()) as Record<string, unknown>;
    expect(body.status).toBe("enabled");
    expect(body.generation).toBe(3);
  });
});

describe("签发闸门与 drain 窗口", () => {
  it("draining / disabled 时签发被拒（WRITE_DISABLED）", async () => {
    await activate();
    const denied = await issue();
    expect(denied.resp.status).toBe(403);
    expect(denied.body.error).toBe("WRITE_DISABLED");
    expect((await outstandingInDb(Date.now()))).toBe(0);
  });

  it("有在途 Lease：过了 TTL 但仍在 grace 内 → 保持 draining；过了 grace → disabled", async () => {
    const issued = await issue();
    const leaseId = String(issued.body.lease_id);
    const activated = await activate();
    expect(activated.body.status).toBe("draining");
    expect(activated.body.outstanding).toBe(1);

    await setExpiry(leaseId, Date.now() - 1_000); // 过 TTL 1s，仍在 3s grace 内
    const stillDraining = await status();
    expect(stillDraining.status).toBe("draining");
    expect(stillDraining.outstanding).toBe(1);

    await setExpiry(leaseId, Date.now() - DRAIN_GRACE_MS - 1_000);
    const drained = await status();
    expect(drained.status).toBe("disabled");
    expect(drained.outstanding).toBe(0);
  });

  it("激活时的 outstanding 与库内计数一致（并发签发不会漏记）", async () => {
    const racing = Array.from({ length: 8 }, () => issue());
    const [activated, ...results] = await Promise.all([activate(), ...racing]);
    const issuedOk = results.filter((r) => r.resp.status === 200).length;
    const now = Date.now();
    expect(activated.body.outstanding).toBe(await outstandingInDb(now));
    // 无论并发结果如何，激活之后都不再有新的成功签发。
    const after = await issue();
    expect(after.resp.status).toBe(403);
    expect(issuedOk).toBeLessThanOrEqual(8);
  });
});

describe("MCP 表面", () => {
  it("draining 后 tools/list 不再含写工具，直调写工具返回 WRITE_DISABLED", async () => {
    const list = async () => {
      const resp = await h.app.request("/mcp", {
        method: "POST",
        headers: {
          host: "127.0.0.1:3999",
          authorization: `Bearer ${mcpToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
      });
      const raw = await resp.text();
      if (raw.length === 0) throw new Error(`empty body, status=${resp.status} www=${resp.headers.get("www-authenticate")}`);
      const line = raw.split("\n").find((l) => l.startsWith("data: "));
      const parsed = JSON.parse((line ?? raw).replace(/^data: /, "")) as {
        result?: { tools: { name: string }[] };
        error?: unknown;
      };
      if (!parsed.result) {
        throw new Error(`tools/list failed: ${resp.status} ${JSON.stringify([...resp.headers])} ${raw.slice(0, 300)}`);
      }
      return parsed.result.tools.map((t) => t.name);
    };

    expect(await list()).toContain("create_record");
    await activate();
    const names = await list();
    expect(names).not.toContain("create_record");

    const call = await h.app.request("/mcp", {
      method: "POST",
      headers: {
        host: "127.0.0.1:3999",
        authorization: `Bearer ${mcpToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "create_record", arguments: { carrier: "text", idempotency_key: randomUUID() } }
      })
    });
    expect(call.status).toBe(200);
    const payload = (await call.json()) as { id: number; error: { code: number; message: string } };
    expect(payload.id).toBe(7);
    expect(payload.error.message).toBe("WRITE_DISABLED");
    expect(payload.error.code).toBe(-32003);
  });
});

describe("运维入口的认证", () => {
  it("没有 operator token 时 /internal 端点不存在（404）", async () => {
    const resp = await h.app.request("/internal/remote-write/status");
    expect(resp.status).toBe(404);
    const wrong = await h.app.request("/internal/remote-write/kill-switch", {
      method: "POST",
      headers: { "x-operator-token": "wrong-token-0123456789", "content-type": "application/json" },
      body: "{}"
    });
    expect(wrong.status).toBe(404);
  });

  it("未配置 operator token 的环境里端点也不存在", async () => {
    h = await createHarness(opts({ operatorToken: undefined }));
    const resp = await h.app.request("/internal/remote-write/status", {
      headers: { "x-operator-token": OPERATOR }
    });
    expect(resp.status).toBe(404);
  });

  it("设备状态查询带撤销语义字段（P2-B2B-5.5A）", async () => {
    const before = await h.app.request("/device/remote-write/status", {
      headers: { authorization: `Bearer ${deviceToken}` }
    });
    const enabled = (await before.json()) as Record<string, unknown>;
    // 语义字段是**纯增量**：既有字段不动，新字段明确「只排空租约账」。
    expect(enabled.status).toBe("enabled");
    expect(enabled.revocation_semantics).toBe("lease_accounting_only");
    expect(enabled.lease_accounting_drained).toBe(false);
    // 恒定能力边界：不是「此刻有在途事务」，而是「本架构不保证即时撤销」。
    expect(enabled.previously_authorized_commit_may_complete).toBe(true);

    await activate();
    // 无在途 Lease → 立即收敛 disabled
    const settled = await status();
    expect(settled.status).toBe("disabled");

    const after = await h.app.request("/device/remote-write/status", {
      headers: { authorization: `Bearer ${deviceToken}` }
    });
    const disabled = (await after.json()) as Record<string, unknown>;
    expect(disabled.status).toBe("disabled");
    expect(disabled.lease_accounting_drained).toBe(true);
    // 关键断言：租约账排空 ≠ 所有本地事务已终止
    expect(disabled.previously_authorized_commit_may_complete).toBe(true);
    expect(disabled.outstanding).toBe(0);
  });

  it("设备状态查询只认设备令牌", async () => {
    const withMcp = await h.app.request("/device/remote-write/status", {
      headers: { authorization: `Bearer ${mcpToken}` }
    });
    expect(withMcp.status).toBe(401);
    const withDevice = await h.app.request("/device/remote-write/status", {
      headers: { authorization: `Bearer ${deviceToken}` }
    });
    expect(withDevice.status).toBe(200);
    const body = (await withDevice.json()) as { status: string };
    expect(body.status).toBe("enabled");
  });
});
