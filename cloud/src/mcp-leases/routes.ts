import type { AppHono, AppContext } from "../context.js";
import { z } from "zod";
import { findDeviceByToken } from "../mcp-devices/device-token.js";
import { completeLease, drainGrant, grantStatus, issueLease, sweepExpired } from "./service.js";
import { mcpGrants } from "../db/schema.js";
import { and, eq } from "drizzle-orm";

const issueSchema = z.object({
  grant_id: z.string().uuid(),
  client_id: z.string().min(1),
  proposal_id: z.string().uuid(),
  tool_name: z.enum(["create_record", "create_tag", "update_record"]),
  params_digest: z.string().regex(/^[0-9a-f]{64}$/),
  grant_epoch: z.number().int().positive()
});
const completeSchema = z.object({
  result: z.enum(["completed", "aborted"]),
  operation_status: z.string().min(1),
  proposal_id: z.string().uuid()
});

async function deviceOf(ctx: AppContext, header: string | undefined) {
  if (!header?.startsWith("Bearer ")) return null;
  return await findDeviceByToken(ctx.db.db, header.slice(7));
}

/** P2-B2B-5.3B：Desktop 专用执行授权端点。不是 MCP Tool，不暴露给 AI 客户端。 */
export function routeExecutionLeases(app: AppHono, ctx: AppContext): void {
  app.post("/device/leases", async (c) => {
    const device = await deviceOf(ctx, c.req.header("authorization"));
    if (!device || device.status !== "active") return c.json({ error: "invalid_token" }, 401);
    const parsed = issueSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_arguments" }, 400);
    await sweepExpired(ctx);
    const result = await issueLease(ctx, device, {
      grantId: parsed.data.grant_id,
      clientId: parsed.data.client_id,
      proposalId: parsed.data.proposal_id,
      toolName: parsed.data.tool_name,
      paramsDigest: parsed.data.params_digest,
      grantEpoch: parsed.data.grant_epoch
    });
    return result.ok ? c.json(result.lease) : c.json({ error: result.code }, 403);
  });

  app.post("/device/leases/:id/complete", async (c) => {
    const device = await deviceOf(ctx, c.req.header("authorization"));
    if (!device || device.status !== "active") return c.json({ error: "invalid_token" }, 401);
    const parsed = completeSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_arguments" }, 400);
    await sweepExpired(ctx);
    const result = await completeLease(ctx, device, c.req.param("id"), {
      status: parsed.data.result,
      operationStatus: parsed.data.operation_status,
      proposalId: parsed.data.proposal_id
    });
    if (!result.ok) return c.json({ error: result.code }, 404);
    return c.json({ ok: true, grant_status: result.grantStatus });
  });

  app.get("/device/grants/:id/status", async (c) => {
    const device = await deviceOf(ctx, c.req.header("authorization"));
    if (!device || device.status !== "active") return c.json({ error: "invalid_token" }, 401);
    await sweepExpired(ctx);
    const status = await grantStatus(ctx, device, c.req.param("id"));
    return status ? c.json(status) : c.json({ error: "not_found" }, 404);
  });

  /** 撤销入口内部使用：把 grant 置为 revoking，并立即排空零在途的情况。 */
  app.post("/internal/grants/:id/begin-revoke", async (c) => {
    const device = await deviceOf(ctx, c.req.header("authorization"));
    if (!device || device.status !== "active") return c.json({ error: "invalid_token" }, 401);
    await sweepExpired(ctx);
    const rows = await ctx.db.db
      .select()
      .from(mcpGrants)
      .where(and(eq(mcpGrants.id, c.req.param("id")), eq(mcpGrants.userId, device.userId)))
      .for("update")
      .limit(1);
    const grant = rows[0];
    if (!grant) return c.json({ error: "not_found" }, 404);
    let status = grant.status;
    if (status === "active") {
      await ctx.db.db
        .update(mcpGrants)
        .set({ status: "revoking" })
        .where(eq(mcpGrants.id, grant.id));
      status = "revoking";
    }
    if (status === "revoking") {
      status = await ctx.db.db.transaction(async (tx) => drainGrant(tx, grant.id));
    }
    return c.json({ status });
  });
}
