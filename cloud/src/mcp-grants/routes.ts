import { drainGrant, sweepExpired } from "../mcp-leases/service.js";
import { eq } from "drizzle-orm";
import { mcpGrants } from "../db/schema.js";
import type { Context } from "hono";
import type { AppContext, AppHono } from "../context.js";
import type { AccessClaims } from "../sessions/jwt.js";
import { createRequireAuth } from "../routes/auth.js";
import { sessionMetaFromRequest } from "../routes/body.js";
import { grantNotFound, invalidRequest } from "../security/errors.js";
import { rateLimit } from "../security/rate-limit.js";
import { revokeMcpGrantAndSessions } from "../mcp-oauth/sessions.js";
import { revokeGrantFromOnlineDevice } from "../mcp-oauth/grant-sync.js";

/**
 * 用户级 MCP Grant 管理路由（Phase 3.1-B）。
 *
 * ## 与 `mcp-devices/routes.ts` 相同的四条纪律
 *
 * 1. **用户身份只从 `authClaims.userId` 取**（已验证的用户 JWT Bearer）。
 *    请求体里的任何 `user_id` 都当不存在——没有一处代码读它。
 *    这里**不存在认证缺口**：Desktop 登录体系（`createRequireAuth`）就是
 *    现成的用户级 API 认证机制，与设备管理同一条验证路径、同一个 keyRing
 *    与 issuer；不需要也不允许发明新认证，更不允许拿 MCP Access Token
 *    （客户端凭据）代替用户管理身份。
 * 2. **错误不泄露归属**：grant 不存在与不属于当前用户返回同一个 404
 *    `grant_not_found`。
 * 3. **顺序不可交换**：先持久化（撤销事务提交），后通知在线设备。通知失败
 *    不影响已提交的撤销——安全边界是 Cloud 每次派发的数据库重读。
 * 4. **响应是字段白名单**：grant_id / status / 计数，不含任何凭据或
 *    scope 明细之外的内容。
 */

/**
 * 取路径里的 grant id（与 `deviceIdOf` 同一收口纪律：显式判空而不是 `!`）。
 */
function grantIdOf(c: Context<{ Variables: { authClaims: AccessClaims } }>): string {
  const id = c.req.param("grantId");
  if (!id) throw invalidRequest("grant id is required");
  return id;
}

export function routeMcpGrants(app: AppHono, ctx: AppContext): void {
  const requireAuth = createRequireAuth(ctx);
  const grantLimiter = rateLimit({
    name: "mcp-grants",
    max: ctx.env.rateLimit.maxAuth,
    windowMs: ctx.env.rateLimit.windowMs,
    trustProxy: ctx.env.trustProxy,
    trustedHops: ctx.env.trustProxyHops,
    maxBuckets: ctx.env.rateLimit.maxBuckets,
  });

  /**
   * 撤销当前用户名下的一条 Grant：`POST /mcp/grants/:grantId/revoke`。
   *
   * 幂等：已撤销的 Grant 再次撤销仍返回 `already_revoked`（200）——**不重复**
   * 更新 Grant 行（不递增 `epoch`）、不重复撤销 Session、不重复写
   * `mcp_grant_revoked` 审计（`revokeMcpGrantAndSessions()` 在事务内提前返回）。
   *
   * 路由**仍会**执行一次尽力而为的在线同步尝试（`revokeGrantFromOnlineDevice()`），
   * 但这不等于「重发一帧」：`forwarder.revokeGrant()` 先按 `grant_id` 查当前连接
   * 是否仍持有该 ctx，查不到即返回 `not_installed`；而 `revokeInstalled()` 在发帧
   * **之前**就已删除 `byGrantId` / `byCtx`，所以首次撤销成功之后，重复请求不会再
   * 产生一条 `grant_update op:"revoke"`。
   *
   * `not_installed` **不代表数据库撤销失败**：撤销已提交且始终有效，安全边界是
   * Cloud 每次派发时对 `mcp_grants` 的重读。因此这里**不承诺**重复请求必然补发
   * 通知帧——只有先前那次同步根本没走到「删 ctx」这一步、且重试时原在线连接仍
   * 保留该 ctx（典型是 `inspectForwarder()` 的临时失败），才可能真正发出帧。
   */
  app.post("/mcp/grants/:grantId/revoke", grantLimiter, requireAuth, async (c) => {
    const userId = c.get("authClaims").userId;
    const grantId = grantIdOf(c);
    const ipHash = sessionMetaFromRequest(c, ctx.env).ipHash;

    const outcome = await revokeMcpGrantAndSessions(
      {
        db: ctx.db.db,
        pepper: ctx.env.sessionTokenPepper,
        logger: ctx.logger,
      },
      { grantId, userId, reason: "user_revoke", ipHash },
    );

    if (!outcome.ok) {
      // 不存在 / 不属于当前用户：同一个 404，固定文案。
      throw grantNotFound();
    }

    /**
     * **数据库已提交**，这一步失败不回滚、不改变响应。
     *
     * 与设备撤销的 `cleanupConnection` 同一取向：通知失败只记日志，绝不把
     * 200 变成 5xx——那会让客户端重试一个已经生效的撤销，而真正的安全边界
     * （派发前数据库重读）从来不依赖这台设备是否在线。
     */
    const sync = await revokeGrantFromOnlineDevice(ctx, {
      userId,
      grantId,
      reason: "user_revoke",
    });
    if (sync.status === "failed" || sync.status === "skipped_offline") {
      ctx.logger.warn("mcp_grant_revoke_sync_failed", {
        grantId: grantId.slice(0, 8),
        status: sync.status,
        reason: sync.reason,
      });
    }

    // P2-B2B-5.3B：撤销事务把状态推进到 revoking；这里在回复前尝试排空。
    // 仍有在途 Lease 时保持 revoking，不向用户谎报最终撤销成功。
    await sweepExpired(ctx);
    await ctx.db.db.transaction(async (tx) => drainGrant(tx, outcome.grantId));
    const current = await ctx.db.db
      .select({ status: mcpGrants.status })
      .from(mcpGrants)
      .where(eq(mcpGrants.id, outcome.grantId))
      .limit(1);
    return c.json({
      grant_id: outcome.grantId,
      status: current[0]?.status ?? "revoking",
      revoked_session_count: outcome.kind === "revoked" ? outcome.revokedSessionCount : 0,
    });
  });
}
