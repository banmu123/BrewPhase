import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeTestDb, ensureDatabaseOrThrow, getTestDb, resetDb } from "../helpers/db.js";
import { mcpResourceFor } from "../../src/mcp-oauth/constants.js";
import type * as AuditModule from "../../src/db/audit.js";
import type { AuthEventInput } from "../../src/db/audit.js";
import type { CimdFetcherDeps, CimdTransportResponse } from "../../src/mcp-oauth/cimd.js";
import {
  CIMD_FETCH_FLOOR_MS,
  InMemoryNegativeCooldown,
  resolveClientForAuthorize,
  type CimdRegistryDeps,
} from "../../src/mcp-oauth/cimd-registry.js";

/**
 * CIMD `client_id_mismatch` 批量撤销后的在线通知（Phase 3.1-D）。
 *
 * 核心断言（全部真实 PostgreSQL）：
 * - **只有 CAS 获胜并实际完成 DB 撤销的记录才进通知列表**（列表来自撤销
 *   UPDATE 的 RETURNING，不是事务外的重查）；
 * - **CAS 失败 → 零通知**；**事务回滚 → 零通知**（不允许提前发）；
 * - **通知失败不改变已提交的 terminal 状态**（registry 侧 try/catch 兜底，
 *   逐 grant 错误隔离由 `revokeGrantsFromOnlineDevices` 负责，另有专测）；
 * - 非 mismatch 的 terminal 路径**永不**触发通知。
 */

const ISSUER = "https://cloud.example.com";
const RESOURCE = mcpResourceFor(ISSUER);
const PUBLIC_V4 = "93.184.216.34";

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
        if (injectedAuditFailure.enabled && input.eventType === "mcp_client_id_mismatch") {
          throw new Error("injected audit failure");
        }
        return actual.recordAuthEvent(db, input);
      },
    ),
  };
});

const handle = await getTestDb();

function makeClock(startIso = "2026-12-01T10:00:00.000Z") {
  let current = new Date(startIso).getTime();
  return {
    now: (): Date => new Date(current),
    advance: (ms: number): void => {
      current += ms;
    },
  };
}

function validDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    client_id: "https://client.example.com/oauth/client.json",
    client_name: "Example Client",
    redirect_uris: ["https://client.example.com/callback"],
    ...overrides,
  };
}

function jsonResponse(doc: unknown): CimdTransportResponse {
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: Buffer.from(JSON.stringify(doc), "utf8"),
    bodyTooLarge: false,
  };
}

function instantFetcher(clock: { now: () => Date }, doc: unknown): { deps: CimdFetcherDeps } {
  return {
    deps: {
      resolve: async () => [{ address: PUBLIC_V4, family: 4 as const }],
      request: async () => jsonResponse(doc),
      now: clock.now,
      monotonic: () => 0,
    },
  };
}

/** mismatch 文档：`client_id` 与请求的 URL 不一致。 */
function mismatchFetcher(clock: { now: () => Date }): { deps: CimdFetcherDeps } {
  return instantFetcher(clock, validDoc({ client_id: "https://evil.example.com/x.json" }));
}

interface NotifyCall {
  grants: Array<{ grantId: string; userId: string }>;
}

function makeRegistryDeps(
  fetcher: CimdFetcherDeps,
  clock: { now: () => Date },
  onNotify?: (call: NotifyCall) => void,
): CimdRegistryDeps {
  return {
    db: handle.db,
    fetcher,
    baseUrl: ISSUER,
    mcpResource: RESOURCE,
    mcpTrustedPeerIdentifiers: [],
    now: clock.now,
    cooldown: new InMemoryNegativeCooldown(),
    audit: async (_input: AuthEventInput) => undefined,
    ...(onNotify
      ? {
          onGrantsRevoked: async (grants: ReadonlyArray<{ grantId: string; userId: string }>) => {
            onNotify({ grants: [...grants] });
          },
        }
      : {}),
  };
}

async function seedCimdClient(clientId: string, opts: { version?: number } = {}): Promise<void> {
  const clockValue = new Date("2026-12-01T09:00:00.000Z");
  await handle.sql`
    insert into mcp_oauth_clients
      (client_id, client_name, redirect_uris, grant_types, token_endpoint_auth_method,
       registration_source, metadata_fetched_at, metadata_cache_expires_at, metadata_version)
    values (
      ${clientId}, 'Seeded', array['https://client.example.com/callback'],
      array['authorization_code'], 'none', 'cimd',
      ${new Date(clockValue.getTime() - CIMD_FETCH_FLOOR_MS - 1000).toISOString()}::timestamptz,
      ${new Date(clockValue.getTime() - 1000).toISOString()}::timestamptz,
      ${opts.version ?? 1}
    )`;
}

async function seedUserAndGrant(clientId: string): Promise<{ userId: string; grantId: string }> {
  const userRows = await handle.sql<{ id: string }[]>`
    insert into users (display_name) values (${"notify-" + Math.random().toString(36).slice(2)}) returning id`;
  const userId = userRows[0]!.id;
  const grantRows = await handle.sql<{ id: string }[]>`
    insert into mcp_grants (user_id, client_id, client_name, scopes, resource, epoch)
    values (${userId}, ${clientId}, 'Reg', array['records:read'], ${RESOURCE}, 1)
    returning id`;
  return { userId, grantId: grantRows[0]!.id };
}

/** 预先已撤销的 Grant（不应出现在通知列表里）。 */
async function revokeGrantInDb(grantId: string): Promise<void> {
  await handle.sql`update mcp_grants set revoked_at = now(), epoch = epoch + 1 where id = ${grantId}`;
}

async function mismatchAuditCount(clientId: string): Promise<number> {
  const rows = await handle.sql<{ n: string }[]>`
    select count(*)::text as n from auth_events
     where event_type = 'mcp_client_id_mismatch' and detail->>'clientId' = ${clientId}`;
  return Number(rows[0]?.n ?? 0);
}

async function grantStates(clientId: string): Promise<{ total: number; revoked: number }> {
  const rows = await handle.sql<{ total: string; revoked: string }[]>`
    select count(*)::text as total,
           count(*) filter (where revoked_at is not null)::text as revoked
      from mcp_grants where client_id = ${clientId}`;
  return { total: Number(rows[0]?.total ?? 0), revoked: Number(rows[0]?.revoked ?? 0) };
}

/** 手工开事务把目标行的 version +1 并持锁不提交（制造 CAS 失败）。 */
async function holdVersionBump(clientId: string): Promise<{ release: () => Promise<void> }> {
  let releaseFn!: () => void;
  const gate = new Promise<void>((r) => (releaseFn = r));
  let signalLocked!: () => void;
  const locked = new Promise<void>((r) => (signalLocked = r));
  const tx = handle.sql
    .begin(async (t) => {
      await t`update mcp_oauth_clients set metadata_version = metadata_version + 1 where client_id = ${clientId}`;
      signalLocked();
      await gate;
    })
    .catch(() => undefined);
  await locked;
  return {
    release: async () => {
      releaseFn();
      await tx;
    },
  };
}

async function waitForLockWaiter(timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await handle.sql<{ pid: number }[]>`
      select pid from pg_stat_activity
       where pid <> pg_backend_pid()
         and wait_event_type = 'Lock'
         and query ilike '%mcp_oauth_clients%'`;
    if (rows.length > 0) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

beforeEach(async () => {
  await ensureDatabaseOrThrow();
  await resetDb(handle);
  injectedAuditFailure.enabled = false;
});

afterAll(async () => {
  await closeTestDb();
});

describe("mismatch 批量撤销 → 在线通知", () => {
  it("CAS 获胜：hook 收到**全部实际被撤销**的 (grantId, userId)，预撤销的不在列表里", async () => {
    const url = "https://notify-multi.example.com/oauth/client.json";
    await seedCimdClient(url, { version: 1 });
    const a = await seedUserAndGrant(url);
    const b = await seedUserAndGrant(url);
    // 预先撤销 A 的第二条 grant：它不参与本次 UPDATE RETURNING。
    const aPreRevoked = await seedUserAndGrant(url);
    await revokeGrantInDb(aPreRevoked.grantId);

    const calls: NotifyCall[] = [];
    const clock = makeClock();
    const result = await resolveClientForAuthorize(
      url,
      makeRegistryDeps(mismatchFetcher(clock).deps, clock, (call) => calls.push(call)),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.reason).toBe("client_id_mismatch");

    expect(calls).toHaveLength(1);
    const notified = calls[0]?.grants ?? [];
    expect(notified).toHaveLength(2);
    expect(notified.map((g) => g.grantId).sort()).toEqual([a.grantId, b.grantId].sort());
    const userIdOfGrant = new Map([
      [a.grantId, a.userId],
      [b.grantId, b.userId],
    ]);
    for (const grant of notified) {
      expect(grant.userId).toBe(userIdOfGrant.get(grant.grantId));
    }

    // DB 侧：三条里恰好两条被本次撤销（预撤销那条 epoch 已 +1、不在通知里）。
    const states = await grantStates(url);
    expect(states).toEqual({ total: 3, revoked: 3 });
    expect(await mismatchAuditCount(url)).toBe(1);
  });

  it("没有 Grant 可撤（撤销零行）→ 不调用通知钩子，terminal 结果不变", async () => {
    const url = "https://notify-empty.example.com/oauth/client.json";
    await seedCimdClient(url, { version: 1 });
    // 不 seed 任何 grant。

    const calls: NotifyCall[] = [];
    const clock = makeClock();
    const result = await resolveClientForAuthorize(
      url,
      makeRegistryDeps(mismatchFetcher(clock).deps, clock, (call) => calls.push(call)),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.reason).toBe("client_id_mismatch");
    expect(calls).toHaveLength(0);
  });

  it("CAS 失败 → 零 DB 写入、零通知", async () => {
    const url = "https://notify-caslose.example.com/oauth/client.json";
    await seedCimdClient(url, { version: 1 });
    await seedUserAndGrant(url);
    await seedUserAndGrant(url);

    const holder = await holdVersionBump(url);
    const calls: NotifyCall[] = [];
    const clock = makeClock();
    const pending = resolveClientForAuthorize(
      url,
      makeRegistryDeps(mismatchFetcher(clock).deps, clock, (call) => calls.push(call)),
    );
    expect(await waitForLockWaiter()).toBe(true);
    await holder.release();
    const result = await pending;

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.reason).toBe("client_id_mismatch");
    expect(calls).toHaveLength(0);
    expect(await grantStates(url)).toEqual({ total: 2, revoked: 0 });
    expect(await mismatchAuditCount(url)).toBe(0);
  });

  it("审计失败 → 事务回滚：撤销未发生，钩子未被调用（不允许提前发通知）", async () => {
    const url = "https://notify-rollback.example.com/oauth/client.json";
    await seedCimdClient(url, { version: 1 });
    await seedUserAndGrant(url);

    injectedAuditFailure.enabled = true;
    const calls: NotifyCall[] = [];
    const clock = makeClock();
    const result = await resolveClientForAuthorize(
      url,
      makeRegistryDeps(mismatchFetcher(clock).deps, clock, (call) => calls.push(call)),
    );
    injectedAuditFailure.enabled = false;

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.status).toBe(500);
    expect(calls).toHaveLength(0);
    expect(await grantStates(url)).toEqual({ total: 1, revoked: 0 });
    expect(await mismatchAuditCount(url)).toBe(0);
  });

  it("通知钩子抛错 → 不影响已提交的撤销，terminal 结果原样返回", async () => {
    const url = "https://notify-throw.example.com/oauth/client.json";
    await seedCimdClient(url, { version: 1 });
    await seedUserAndGrant(url);

    const clock = makeClock();
    const result = await resolveClientForAuthorize(
      url,
      makeRegistryDeps(mismatchFetcher(clock).deps, clock, () => {
        throw new Error("notification channel exploded");
      }),
    );

    // 通知失败被 registry 兜底吞掉：结果仍然是 client_id_mismatch（400）。
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.reason).toBe("client_id_mismatch");
      expect(result.failure.status).toBe(400);
    }
    // 撤销已提交（通知失败不回滚）。
    expect(await grantStates(url)).toEqual({ total: 1, revoked: 1 });
    expect(await mismatchAuditCount(url)).toBe(1);
  });

  it("非 mismatch 的 terminal（document_invalid）→ 永不触发通知", async () => {
    const url = "https://notify-docinvalid.example.com/oauth/client.json";
    await seedCimdClient(url, { version: 1 });

    const calls: NotifyCall[] = [];
    const clock = makeClock();
    // 合法 JSON 但缺 redirect_uris → document_invalid（terminal，无撤销语义）。
    const badDoc = { client_id: url, client_name: "Broken" };
    const result = await resolveClientForAuthorize(
      url,
      makeRegistryDeps(instantFetcher(clock, badDoc).deps, clock, (call) => calls.push(call)),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.reason).toBe("document");
    expect(calls).toHaveLength(0);
    expect(await mismatchAuditCount(url)).toBe(0);
  });

  it("省略 onGrantsRevoked 钩子（纯 HTTP 测试形态）→ 一切照常", async () => {
    const url = "https://notify-nohook.example.com/oauth/client.json";
    await seedCimdClient(url, { version: 1 });
    await seedUserAndGrant(url);

    const clock = makeClock();
    const result = await resolveClientForAuthorize(
      url,
      makeRegistryDeps(mismatchFetcher(clock).deps, clock),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.reason).toBe("client_id_mismatch");
    expect(await grantStates(url)).toEqual({ total: 1, revoked: 1 });
  });
});
