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
   * 幂等：已撤销的 Grant 再次撤销返回 `already_revoked`（200）——不重复
   * 递增 epoch、不重复写审计；但**仍会**重发一次在线通知。这不是多余：
   * 客户端重试常常正是上一次「DB 已撤、通知失败」的重放，重发一次
   * `grant_update op:"revoke"` 能把丢掉的通知补上（设备没装这条 grant 时
   * 转发层返回 `not_installed`，零成本）。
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

    return c.json({
      grant_id: outcome.grantId,
      status: outcome.kind,
      revoked_session_count: outcome.kind === "revoked" ? outcome.revokedSessionCount : 0,
    });
  });
}
