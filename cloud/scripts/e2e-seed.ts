/**
 * 端到端写入验收种子（临时脚本，验收完成后删除）。
 *
 * 它只做一件事：用**真实的 Cloud 路由**注册一台设备，再往库里写一条带写
 * scope 的 grant / session，最后签一枚 MCP access token。
 *
 * 刻意走 `/mcp-devices/register` + `/credentials` 而不是直接插设备行：
 * 那两条路由负责生成 device_token、claim_secret 与绑定关系，直接插库等于
 * 跳过被验收的对象本身。
 */
import { randomUUID } from "node:crypto";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import postgres from "postgres";

import { createKeyRing, signAccessToken, TOKEN_AUDIENCE } from "../src/sessions/jwt.js";
import { signMcpAccessToken } from "../src/mcp-oauth/tokens.js";
import { MCP_SCOPES } from "../src/mcp-oauth/constants.js";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:3100";
const DATABASE_URL = process.env.DATABASE_URL!;
const JWT_KEY = process.env.JWT_SIGNING_KEY!;

const WRITE_SCOPES = [...MCP_SCOPES];

async function main(): Promise<void> {
  const sql = postgres(DATABASE_URL, { max: 2, onnotice: () => {} });

  // 1. 用户
  const userRows = await sql<{ id: string }[]>`
    insert into users (display_name) values ('E2E Write Tester') returning id`;
  const userId = userRows[0]!.id;

  // 2. 用户会话 token（register/claim 的用户凭据域）
  const ring = createKeyRing(JWT_KEY);
  const sessionId = randomUUID();
  const userToken = await signAccessToken(
    ring,
    { userId, sessionId },
    { issuer: BASE, ttlSeconds: 3600 }
  );

  // 3. 真实注册路由
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const rawPub = publicKey.export({ format: "jwk" }).x as string;
  const pkcs8 = privateKey.export({ format: "pem", type: "pkcs8" }).toString();

  const regRes = await fetch(`${BASE}/mcp-devices/register`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${userToken}` },
    body: JSON.stringify({
      name: "e2e-desktop",
      platform: "darwin",
      public_key: rawPub,
      app_version: "e2e",
    }),
  });
  const regText = await regRes.text();
  if (regRes.status !== 200 && regRes.status !== 201) {
    throw new Error(`register failed ${regRes.status}: ${regText.slice(0, 300)}`);
  }
  const reg = JSON.parse(regText) as {
    device_id: string;
    confirm_code: string;
    claim_secret: string;
    expires_in: number;
  };

  // 3b. 设备确认（真实流程里由用户在浏览器输入 6 位码；此处用同一个用户 token 代劳）
  const confirmRes = await fetch(`${BASE}/mcp-devices/${encodeURIComponent(reg.device_id)}/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${userToken}` },
    body: JSON.stringify({ confirm_code: reg.confirm_code }),
  });
  if (confirmRes.status !== 200 && confirmRes.status !== 204) {
    throw new Error(`confirm failed ${confirmRes.status}: ${(await confirmRes.text()).slice(0, 200)}`);
  }

  // 4. 领取设备凭据
  const claimRes = await fetch(`${BASE}/mcp-devices/${encodeURIComponent(reg.device_id)}/credentials`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${userToken}` },
    body: JSON.stringify({ claim_secret: reg.claim_secret }),
  });
  const claimText = await claimRes.text();
  if (claimRes.status !== 200) {
    throw new Error(`claim failed ${claimRes.status}: ${claimText.slice(0, 300)}`);
  }
  const claim = JSON.parse(claimText) as { device_token: string; token_expires_at?: string };

  // 5. grant + session（带全部 8 个 scope）
  const resource = `${BASE}/mcp`;
  const clientId = "https://claude.ai/.well-known/oauth-client-metadata.json";
  const grantRows = await sql<{ id: string }[]>`
    insert into mcp_grants (user_id, client_id, client_name, scopes, resource, epoch, status)
    values (${userId}, ${clientId}, 'Claude (e2e)', ${WRITE_SCOPES}, ${resource}, 1, 'active')
    returning id`;
  const grantId = grantRows[0]!.id;

  const sessionRows = await sql<{ id: string }[]>`
    insert into mcp_sessions (user_id, grant_id, client_id, issued_scope, resource, absolute_expires_at)
    values (${userId}, ${grantId}, ${clientId}, ${WRITE_SCOPES}, ${resource}, now() + interval '90 days')
    returning id`;
  const mcpSessionId = sessionRows[0]!.id;

  // 6. MCP access token（aud = <BASE>/mcp）
  const mcpToken = await signMcpAccessToken(
    ring,
    { userId, sessionId: mcpSessionId, clientId, scope: WRITE_SCOPES },
    { issuer: BASE, resource, ttlSeconds: 900 }
  );

  const out = {
    base: BASE,
    userId,
    userToken,
    deviceId: reg.device_id,
    deviceToken: claim.device_token,
    privateKeyPkcs8: pkcs8,
    publicKeyRaw: rawPub,
    grantId,
    mcpSessionId,
    clientId,
    resource,
    mcpToken,
    scopes: WRITE_SCOPES,
  };
  const outputPath = process.env.E2E_SEED_OUT ?? "/tmp/bp-e2e/seed.json";
  writeFileSync(outputPath, JSON.stringify(out, null, 2), { mode: 0o600 });
  console.log("[seed] wrote %s", outputPath);
  console.log("[seed] ok device_id=%s grant=%s scopes=%d", reg.device_id.slice(0, 8), grantId.slice(0, 8), WRITE_SCOPES.length);
  await sql.end({ timeout: 5 });
}

main().catch((err) => {
  console.error("[seed] failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
