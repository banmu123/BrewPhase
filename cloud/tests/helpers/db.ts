import { createDb, type DbHandle } from "../../src/db/client.js";
import { TEST_DATABASE_URL } from "./env.js";

let shared: DbHandle | undefined;

export async function getTestDb(): Promise<DbHandle> {
  shared ??= createDb(TEST_DATABASE_URL);
  return shared;
}

/** 清空全部业务表（保留 schema），测试之间互相隔离。 */
export async function resetDb(handle: DbHandle): Promise<void> {
  // 五张 MCP OAuth 表（0003）显式列出而不是靠 `cascade` 传递：
  // `mcp_oauth_clients` 没有指向 users 的外键，漏掉它会跨用例泄漏注册项。
  // P2-B2B-5.3C：Kill Switch 是跨用例的全局状态，必须回到初始 enabled，
  // 否则前一个用例的 DISABLED 会泄漏到下一个用例（这正是真实的进程语义）。
  await handle.sql`
    insert into mcp_remote_write_control (scope, status, generation)
    values ('global', 'enabled', 1)
    on conflict (scope) do update
      set status = 'enabled', generation = 1, activated_at_ms = null,
          drained_at_ms = null, reason = null, updated_at = now()`;
  await handle.sql`truncate table mcp_refresh_tokens, mcp_sessions, mcp_auth_codes, mcp_auth_requests, mcp_oauth_clients, mcp_grants, mcp_devices, auth_events, oauth_codes, oauth_transactions, auth_sessions, user_identities, users restart identity cascade`;
}

export async function closeTestDb(): Promise<void> {
  if (shared) {
    await shared.close();
    shared = undefined;
  }
}

export async function ensureDatabaseOrThrow(): Promise<void> {
  const handle = await getTestDb();
  try {
    await handle.ping();
  } catch (err) {
    throw new Error(
      `Integration tests require a reachable PostgreSQL at TEST_DATABASE_URL.\n` +
        `Current: ${TEST_DATABASE_URL}\n` +
        `Start one with: docker run -d --name brewphase-cloud-test-pg -e POSTGRES_USER=brewphase ` +
        `-e POSTGRES_PASSWORD=brewphase -e POSTGRES_DB=brewphase_cloud_test -p 54329:5432 postgres:16-alpine\n` +
        `Underlying error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
