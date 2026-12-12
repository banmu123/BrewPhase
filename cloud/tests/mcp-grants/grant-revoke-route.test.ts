import { beforeEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../helpers/harness.js";
import { accessTokenFor, authHeaders } from "../helpers/mcp-devices.js";
import { seedClient, seedGrant, seedSession, seedUser } from "../helpers/oauth-db.js";
import { resetRateLimiter } from "../../src/security/rate-limit.js";

/**
 * 用户级 Grant 撤销入口：`POST /mcp/grants/:grantId/revoke`（Phase 3.1-B）。
 *
 * 认证体系说明（任务书 §五 特别要求）：本路由使用**现有**的用户级 API
 * 认证机制——`createRequireAuth`（Desktop 用户 JWT Bearer，与
 * `/mcp-devices/*` 同一条验证路径、同一个 keyRing 与 issuer）。项目**存在**
 * 完整的用户认证体系，因此不存在「需要暂停并报告认证缺口」的情形；
 * 也不使用 MCP Access Token（客户端凭据域）代替用户管理身份。
 *
 * 身份纪律与 `mcp-devices/routes.ts` 相同：用户身份**只**从已验证的 JWT
 * claims 取，请求体里的任何 `user_id` 都不会被读取。
 */

let h: Harness;
let userId: string;
let otherUserId: string;
let token: string;
let otherToken: string;
let clientId: string;
let grantId: string;

beforeEach(async () => {
  resetRateLimiter();
  h = await createHarness();
  userId = await seedUser(h.db.sql, "grant-owner");
  otherUserId = await seedUser(h.db.sql, "grant-attacker");
  token = await accessTokenFor(h, userId);
  otherToken = await accessTokenFor(h, otherUserId);
  clientId = await seedClient(h.db.sql, { clientId: "chatgpt-route-test" });
  grantId = await seedGrant(h.db.sql, userId, { clientId, scopes: ["records:read"] });
});

async function seedSessionsForOwner(count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    ids.push(await seedSession(h.db.sql, { userId, grantId, clientId }));
  }
  return ids;
}

async function grantState(): Promise<{ revoked_at: string | null; epoch: number }> {
  const rows = await h.db.sql<{ revoked_at: string | null; epoch: number }[]>`
    select revoked_at::text as revoked_at, epoch from mcp_grants where id = ${grantId}`;
  return rows[0] as { revoked_at: string | null; epoch: number };
}

async function grantAuditCount(): Promise<number> {
  const rows = await h.db.sql<{ n: string }[]>`
    select count(*)::text as n from auth_events
     where event_type = 'mcp_grant_revoked' and detail->>'grantId' = ${grantId}`;
  return Number(rows[0]?.n ?? 0);
}

async function revoke(
  withToken: string,
  grantIdOverride?: string,
  body: Record<string, unknown> = {},
): Promise<Response> {
  return h.app.request(`/mcp/grants/${grantIdOverride ?? grantId}/revoke`, {
    method: "POST",
    headers: authHeaders(withToken),
    body: JSON.stringify(body),
  });
}

describe("认证与身份", () => {
  it("未认证（无 Bearer）→ 401 invalid_token", async () => {
    const resp = await h.app.request(`/mcp/grants/${grantId}/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(resp.status).toBe(401);
    expect(await resp.json()).toMatchObject({ error: "invalid_token" });
    expect((await grantState()).revoked_at).toBeNull();
  });

  it("坏 token → 401；撤销未发生", async () => {
    const resp = await h.app.request(`/mcp/grants/${grantId}/revoke`, {
      method: "POST",
      headers: authHeaders("not-a-token"),
    });
    expect(resp.status).toBe(401);
    expect((await grantState()).revoked_at).toBeNull();
  });

  it("用户 A 不能撤销用户 B 的 Grant：404，与「不存在」不可区分", async () => {
    await seedSessionsForOwner(1);
    const resp = await revoke(otherToken);
    expect(resp.status).toBe(404);
    expect(await resp.json()).toMatchObject({ error: "grant_not_found" });
    expect((await grantState()).revoked_at).toBeNull();
    expect(await grantAuditCount()).toBe(0);
  });

  it("恶意构造 user_id 不改变实际认证身份：请求体里的 user_id 被完全忽略", async () => {
    await seedSessionsForOwner(1);
    // A 的 token + B 的 grant + body 声称自己是 A（owner）：身份只来自 JWT，
    // 结果仍然是「B 的 grant 不是你的」→ 404，绝不因为 body 里的 user_id 放行。
    const forged = await revoke(otherToken, undefined, { user_id: userId });
    expect(forged.status).toBe(404);
    expect((await grantState()).revoked_at).toBeNull();

    // 反向也成立：A 的 token 撤 A 自己的 grant，body 里的假 user_id 不影响成功。
    const genuine = await revoke(token, undefined, { user_id: otherUserId });
    expect(genuine.status).toBe(200);
    expect((await grantState()).revoked_at).not.toBeNull();
  });

  it("grantId 不存在 → 404 grant_not_found", async () => {
    const resp = await revoke(token, "00000000-0000-4000-8000-00000000ffff");
    expect(resp.status).toBe(404);
    expect(await resp.json()).toMatchObject({ error: "grant_not_found" });
  });
});

describe("成功撤销与幂等", () => {
  it("撤销成功：200 返回计数，Grant 与 Session 在库里确实被撤销", async () => {
    const sessionIds = await seedSessionsForOwner(2);
    const resp = await revoke(token);

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      grant_id: string;
      status: string;
      revoked_session_count: number;
    };
    expect(body).toEqual({ grant_id: grantId, status: "revoked", revoked_session_count: 2 });

    const state = await grantState();
    expect(state.revoked_at).not.toBeNull();
    expect(state.epoch).toBe(2);

    const sessions = await h.db.sql<{ id: string; revoked_reason: string | null }[]>`
      select id, revoked_reason from mcp_sessions where grant_id = ${grantId}`;
    expect(sessions.map((s) => s.id).sort()).toEqual([...sessionIds].sort());
    for (const session of sessions) {
      expect(session.revoked_reason).toBe("grant_revoked");
    }

    // 聚合审计一条，含用户与 ip hash 域（值不校验明文 IP）。
    const audits = await h.db.sql<{ user_id: string | null; detail: Record<string, unknown> }[]>`
      select user_id, detail from auth_events where event_type = 'mcp_grant_revoked'`;
    expect(audits).toHaveLength(1);
    expect(audits[0]?.user_id).toBe(userId);
    expect(audits[0]?.detail).toMatchObject({
      grantId,
      clientId,
      reason: "user_revoke",
      revokedSessionCount: 2,
      epoch: 2,
    });

    // 响应里没有任何凭据形态的字段。
    expect(JSON.stringify(body).toLowerCase()).not.toContain("token");
  });

  it("已撤销再次撤销：already_revoked，epoch 与审计都不再变化", async () => {
    await seedSessionsForOwner(1);
    await revoke(token);
    const epochAfterFirst = (await grantState()).epoch;
    const revokedAtAfterFirst = (await grantState()).revoked_at;

    const second = await revoke(token);
    expect(second.status).toBe(200);
    // P2-B2B-5.3B：status 现在是状态机（active/revoking/revoked），
    // 不再是 outcome kind；重复撤销仍幂等（epoch / revoked_at / 审计不变）。
    expect(await second.json()).toEqual({ grant_id: grantId, status: "revoked", revoked_session_count: 0 });

    expect((await grantState()).epoch).toBe(epochAfterFirst);
    expect((await grantState()).revoked_at).toBe(revokedAtAfterFirst);
    expect(await grantAuditCount()).toBe(1);
  });
});

describe("限流", () => {
  it("超出桶额度 → 429 rate_limited", async () => {
    // 专用 harness：把 mcp-grants 桶压到 2（beforeEach 的默认 harness 已被本测试重建）。
    await h.close();
    h = await createHarness({ rateLimit: { maxAuth: 2 } });
    const t = await accessTokenFor(h, userId);

    const first = await revoke(t);
    const second = await revoke(t, "00000000-0000-4000-8000-00000000ffff");
    // 前两个请求消耗额度（404 也计数——限流发生在业务处理之前）。
    expect(first.status).toBe(404);
    expect(second.status).toBe(404);

    const third = await revoke(t, "00000000-0000-4000-8000-00000000fffe");
    expect(third.status).toBe(429);
    expect(await third.json()).toMatchObject({ error: "rate_limited" });
  });
});

describe("RFC 7009 语义不受影响", () => {
  it("POST /mcp/oauth/revoke 对无效 token 仍返回 200（不是 Grant 撤销）", async () => {
    await seedSessionsForOwner(1);
    // RFC 7009 §2.2：无效 token 一律 200。随机串不是 refresh token 也不是
    // 合法 JWT——按「无效 Token」处理，**不产生任何 Grant 级副作用**。
    const resp = await h.app.request("/mcp/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: "random-garbage-value", client_id: clientId }).toString(),
    });
    expect(resp.status).toBe(200);

    // Grant 与 Session 都原样保留：RFC 7009 撤销的是 Session，永不升级为 Grant。
    expect((await grantState()).revoked_at).toBeNull();
    expect((await grantState()).epoch).toBe(1);
    const sessions = await h.db.sql<{ revoked_at: Date | null }[]>`
      select revoked_at from mcp_sessions where grant_id = ${grantId}`;
    expect(sessions.every((s) => s.revoked_at === null)).toBe(true);
    expect(await grantAuditCount()).toBe(0);
  });
});
