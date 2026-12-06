import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { closeTestDb, ensureDatabaseOrThrow, getTestDb, resetDb } from "../helpers/db.js";
import { MCP_TEST_PEPPER, seedMcpOAuthFixture, type McpOAuthFixture } from "../helpers/mcp-oauth.js";
import { seedSession } from "../helpers/oauth-db.js";
import { createMcpSession, revokeMcpGrantAndSessions } from "../../src/mcp-oauth/sessions.js";
import { mcpGrants, mcpSessions } from "../../src/db/schema.js";
import type * as AuditModule from "../../src/db/audit.js";
import type { Database } from "../../src/db/client.js";

/**
 * 用户级 Grant 撤销事务（Phase 3.1-A）。
 *
 * **全程真实 PostgreSQL**：归属校验、epoch 原子递增、幂等与并发都由
 * 行锁与真实提交裁决，不用 mock 模拟事务语义（任务书 §九 明确要求）。
 *
 * 审计失败注入走 `vi.mock`（与 cimd-registry.test.ts 同一手法）：只对
 * `mcp_grant_revoked` 事件抛错，其余事件保持真实行为——这样能直接证明
 * 「审计与撤销同事务、失败即整体回滚」，而不是靠阅读代码相信它。
 */

const injectedAuditFailure = vi.hoisted(() => ({ enabled: false }));

vi.mock("../../src/db/audit.js", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof AuditModule;
  return {
    ...actual,
    recordAuthEvent: vi.fn(
      async (
        db: Parameters<typeof AuditModule.recordAuthEvent>[0],
        input: Parameters<typeof AuditModule.recordAuthEvent>[1],
      ) => {
        if (injectedAuditFailure.enabled && input.eventType === "mcp_grant_revoked") {
          throw new Error("injected audit failure");
        }
        return actual.recordAuthEvent(db, input);
      },
    ),
  };
});

const handle = await getTestDb();

beforeEach(async () => {
  await ensureDatabaseOrThrow();
  await resetDb(handle);
  injectedAuditFailure.enabled = false;
});

afterAll(async () => {
  await closeTestDb();
});

async function grantRow(grantId: string): Promise<typeof mcpGrants.$inferSelect> {
  const rows = await handle.db.select().from(mcpGrants).where(eq(mcpGrants.id, grantId)).limit(1);
  const row = rows[0];
  if (!row) throw new Error("grant row missing");
  return row;
}

async function grantEpoch(grantId: string): Promise<number> {
  return (await grantRow(grantId)).epoch;
}

async function sessionStates(grantId: string): Promise<
  Array<{ id: string; revokedAt: Date | null; revokedReason: string | null }>
> {
  return handle.db
    .select({ id: mcpSessions.id, revokedAt: mcpSessions.revokedAt, revokedReason: mcpSessions.revokedReason })
    .from(mcpSessions)
    .where(eq(mcpSessions.grantId, grantId));
}

async function grantRevokeAuditRows(grantId: string): Promise<
  Array<{ user_id: string | null; ip_hash: string; detail: Record<string, unknown> }>
> {
  return handle.sql`
    select user_id, ip_hash, detail from auth_events
     where event_type = 'mcp_grant_revoked' and detail->>'grantId' = ${grantId}`;
}

async function grantRevokeAuditCount(grantId: string): Promise<number> {
  return (await grantRevokeAuditRows(grantId)).length;
}

describe("正常撤销", () => {
  it("撤销 Grant + 全部关联 Session + 一条聚合审计，epoch 原子 +1", async () => {
    const f = await seedMcpOAuthFixture(handle);
    // 两条活 Session（走真实创建路径）+ 一条**预先已撤销**的（不该被动）。
    const s1 = await createMcpSession(f.deps, { userId: f.userId, grantId: f.grantId, issuedScope: ["records:read"] });
    const s2 = await createMcpSession(f.deps, { userId: f.userId, grantId: f.grantId, issuedScope: ["coffee:read"] });
    const preRevokedAt = new Date(f.clock.current().getTime() - 60_000);
    await seedSession(handle.sql, {
      userId: f.userId,
      grantId: f.grantId,
      clientId: f.clientId,
      revokedAt: preRevokedAt,
      revokedReason: "refresh_reuse",
    });

    const outcome = await revokeMcpGrantAndSessions(f.deps, {
      grantId: f.grantId,
      userId: f.userId,
      reason: "user_revoke",
      ipHash: "ip-hash-1",
    });

    expect(outcome).toMatchObject({
      ok: true,
      kind: "revoked",
      grantId: f.grantId,
      userId: f.userId,
      clientId: f.clientId,
      epoch: 2,
      revokedSessionCount: 2,
    });

    const grant = await grantRow(f.grantId);
    expect(grant.revokedAt).not.toBeNull();
    expect(grant.revokedAt?.getTime()).toBe(f.clock.current().getTime());
    expect(grant.epoch).toBe(2);

    const sessions = await sessionStates(f.grantId);
    expect(sessions).toHaveLength(3);
    for (const session of sessions) {
      expect(session.revokedAt).not.toBeNull();
      if (session.id === s1.sessionId || session.id === s2.sessionId) {
        // Session 的死因是「Grant 被撤销」——用户的动作动机只进 Grant 级审计。
        expect(session.revokedReason).toBe("grant_revoked");
      }
    }
    // 预先已撤销的 Session 不被改写（不覆盖它原本的死因与时间）。
    const untouched = sessions.find((s) => s.id !== s1.sessionId && s.id !== s2.sessionId);
    expect(untouched?.revokedReason).toBe("refresh_reuse");
    expect(untouched?.revokedAt?.getTime()).toBe(preRevokedAt.getTime());

    const audits = await grantRevokeAuditRows(f.grantId);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.user_id).toBe(f.userId);
    expect(audits[0]?.ip_hash).toBe("ip-hash-1");
    expect(audits[0]?.detail).toMatchObject({
      clientId: f.clientId,
      reason: "user_revoke",
      revokedSessionCount: 2,
      epoch: 2,
    });
  });

  it("审计不包含任何凭据形态的字段", async () => {
    const f = await seedMcpOAuthFixture(handle);
    const session = await createMcpSession(f.deps, {
      userId: f.userId,
      grantId: f.grantId,
      issuedScope: ["records:read"],
    });
    await revokeMcpGrantAndSessions(f.deps, {
      grantId: f.grantId,
      userId: f.userId,
      reason: "user_revoke",
    });

    const rows = await handle.sql<{ detail: Record<string, unknown> }[]>`
      select detail from auth_events where event_type = 'mcp_grant_revoked'`;
    const serialized = JSON.stringify(rows[0]?.detail ?? {});
    expect(serialized).not.toContain(session.refreshToken ?? "");
    expect(serialized.toLowerCase()).not.toContain("token");
  });
});

describe("归属与存在性（不泄露）", () => {
  it("别人的 Grant：not_found，且零写入零审计", async () => {
    const owner = await seedMcpOAuthFixture(handle);
    // 另一个用户（独立 fixture，不同 client 避免唯一索引冲突）。
    const attacker = await seedMcpOAuthFixture(handle, { clientId: "attacker-client" });

    const outcome = await revokeMcpGrantAndSessions(attacker.deps, {
      grantId: owner.grantId,
      userId: attacker.userId,
      reason: "user_revoke",
    });

    expect(outcome).toEqual({ ok: false, kind: "not_found" });
    const grant = await grantRow(owner.grantId);
    expect(grant.revokedAt).toBeNull();
    expect(grant.epoch).toBe(1);
    expect(await grantRevokeAuditCount(owner.grantId)).toBe(0);
    const sessions = await sessionStates(owner.grantId);
    expect(sessions.every((r) => r.revokedAt === null)).toBe(true);
  });

  it("不存在的 Grant：与「不属于你」返回同一个结果", async () => {
    const f = await seedMcpOAuthFixture(handle);
    const missing = await revokeMcpGrantAndSessions(f.deps, {
      grantId: "00000000-0000-4000-8000-000000000000",
      userId: f.userId,
      reason: "user_revoke",
    });
    const foreign = await seedMcpOAuthFixture(handle, { clientId: "foreign-client" });
    const foreignOutcome = await revokeMcpGrantAndSessions(f.deps, {
      grantId: foreign.grantId,
      userId: f.userId,
      reason: "user_revoke",
    });
    // 同一个结果 = grant_id 不成为归属探针。
    expect(missing).toEqual({ ok: false, kind: "not_found" });
    expect(foreignOutcome).toEqual(missing);
  });
});

describe("幂等", () => {
  it("已撤销再次撤销：already_revoked，epoch 不变、审计不重复、Session 不被改写", async () => {
    const f = await seedMcpOAuthFixture(handle);
    await createMcpSession(f.deps, { userId: f.userId, grantId: f.grantId, issuedScope: ["records:read"] });

    const first = await revokeMcpGrantAndSessions(f.deps, {
      grantId: f.grantId,
      userId: f.userId,
      reason: "user_revoke",
    });
    expect(first.ok).toBe(true);
    const epochAfterFirst = await grantEpoch(f.grantId);
    const sessionsAfterFirst = await sessionStates(f.grantId);
    const revokedAtAfterFirst = (await grantRow(f.grantId)).revokedAt?.getTime();

    f.clock.advance(5000);
    const second = await revokeMcpGrantAndSessions(f.deps, {
      grantId: f.grantId,
      userId: f.userId,
      reason: "user_revoke",
    });

    expect(second).toMatchObject({ ok: true, kind: "already_revoked", grantId: f.grantId, epoch: epochAfterFirst });
    expect(await grantEpoch(f.grantId)).toBe(epochAfterFirst);
    expect((await grantRow(f.grantId)).revokedAt?.getTime()).toBe(revokedAtAfterFirst);
    expect(await sessionStates(f.grantId)).toEqual(sessionsAfterFirst);
    expect(await grantRevokeAuditCount(f.grantId)).toBe(1);
  });
});

describe("并发（真实行锁裁决）", () => {
  it("两个并发撤销：恰好一次状态转换、epoch 只 +1、审计只有一条", async () => {
    const f = await seedMcpOAuthFixture(handle);
    await createMcpSession(f.deps, { userId: f.userId, grantId: f.grantId, issuedScope: ["records:read"] });

    const input = { grantId: f.grantId, userId: f.userId, reason: "user_revoke" as const };
    const [a, b] = await Promise.all([
      revokeMcpGrantAndSessions(f.deps, input),
      revokeMcpGrantAndSessions(f.deps, input),
    ]);

    const kinds = [a, b].map((outcome) => (outcome.ok ? outcome.kind : "not_found")).sort();
    expect(kinds).toEqual(["already_revoked", "revoked"]);
    const revoked = [a, b].find((outcome) => outcome.ok && outcome.kind === "revoked");
    expect(revoked).toMatchObject({ ok: true, kind: "revoked", epoch: 2 });
    expect(await grantEpoch(f.grantId)).toBe(2);
    expect(await grantRevokeAuditCount(f.grantId)).toBe(1);
  });

  it("并发 20 轮撤销 vs 创建：无 40P01 死锁，且撤销完成后没有有效 Session", async () => {
    // 锁序约定「grant 行 → session 行」：撤销与 createMcpSession 都先碰 grant 行。
    // 这条用例在 PostgreSQL 真的报 40P01 时变红（同 grant-race.test.ts 的取向）。
    const errors: unknown[] = [];
    for (let round = 0; round < 20; round += 1) {
      await resetDb(handle);
      const f: McpOAuthFixture = await seedMcpOAuthFixture(handle, {
        clientId: `revoke-deadlock-${round}`,
        userId: undefined,
      });

      const creating = createMcpSession(f.deps, {
        userId: f.userId,
        grantId: f.grantId,
        issuedScope: ["records:read"],
      }).then(
        (value) => ({ ok: true as const, value }),
        () => ({ ok: false as const }),
      );

      const revoking = revokeMcpGrantAndSessions(f.deps, {
        grantId: f.grantId,
        userId: f.userId,
        reason: "user_revoke",
      }).catch((error: unknown) => {
        errors.push(error);
        return null;
      });

      const [created] = await Promise.all([creating, revoking]);
      const sessions = await sessionStates(f.grantId);

      if (!created.ok) {
        // 撤销赢：不许有 Session。
        expect(sessions, `round ${round}`).toHaveLength(0);
      } else {
        // 创建赢：Session 必须已被撤销扫到。
        expect(sessions, `round ${round}`).toHaveLength(1);
        expect(sessions[0]?.revokedAt, `round ${round}`).not.toBeNull();
      }
    }
    const deadlocks = errors.filter((error) => (error as { code?: string }).code === "40P01");
    expect(
      deadlocks,
      `unexpected deadlocks: ${JSON.stringify(errors.map((e) => (e as { code?: string }).code))}`,
    ).toHaveLength(0);
  });
});

describe("审计与事务一致性", () => {
  it("审计失败 → 整个事务回滚：Grant 未撤销、Session 未撤销、无审计", async () => {
    const f = await seedMcpOAuthFixture(handle);
    const session = await createMcpSession(f.deps, {
      userId: f.userId,
      grantId: f.grantId,
      issuedScope: ["records:read"],
    });

    injectedAuditFailure.enabled = true;
    let thrown: unknown = null;
    try {
      await revokeMcpGrantAndSessions(f.deps, {
        grantId: f.grantId,
        userId: f.userId,
        reason: "user_revoke",
      });
    } catch (error) {
      thrown = error;
    } finally {
      injectedAuditFailure.enabled = false;
    }
    expect(thrown).not.toBeNull();

    const grant = await grantRow(f.grantId);
    expect(grant.revokedAt).toBeNull();
    expect(grant.epoch).toBe(1);
    const sessions = await sessionStates(f.grantId);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).toBe(session.sessionId);
    expect(sessions[0]?.revokedAt).toBeNull();
    expect(await grantRevokeAuditCount(f.grantId)).toBe(0);
  });

  it("数据库整体失败时状态保持一致（事务不可半提交）", async () => {
    const f = await seedMcpOAuthFixture(handle);
    await createMcpSession(f.deps, { userId: f.userId, grantId: f.grantId, issuedScope: ["records:read"] });

    const failingDb = new Proxy(f.deps.db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return () => Promise.reject(new Error("injected transaction failure"));
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    await expect(
      revokeMcpGrantAndSessions(
        { db: failingDb as unknown as Database, pepper: MCP_TEST_PEPPER, now: f.clock.now },
        { grantId: f.grantId, userId: f.userId, reason: "user_revoke" },
      ),
    ).rejects.toThrow("injected transaction failure");

    const grant = await grantRow(f.grantId);
    expect(grant.revokedAt).toBeNull();
    expect(grant.epoch).toBe(1);
    expect(await grantRevokeAuditCount(f.grantId)).toBe(0);
  });
});
