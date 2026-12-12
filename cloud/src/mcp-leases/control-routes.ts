import type { AppHono, AppContext } from "../context.js";
import { findDeviceByToken } from "../mcp-devices/device-token.js";
import { activateKillSwitch, enableRemoteWrite, readControl, settleControl } from "./control.js";
import { sweepExpired } from "./service.js";

/**
 * P2-B2B-5.3C：Kill Switch 的运行期入口与状态查询。
 *
 * 两个面：
 * - `/internal/remote-write/*`：运维面，要求 `x-operator-token` 与
 *   `BREWPHASE_OPERATOR_TOKEN` 逐字符相等；未配置该 env 时端点**不存在**（404），
 *   不是「空令牌放行」。
 * - `/device/remote-write/status`：设备面，只读，走真实 device_token 认证，
 *   供 Desktop 展示 DRAINING / DISABLED。
 */

function operatorAllowed(ctx: AppContext, header: string | undefined): boolean {
  const expected = ctx.env.operatorToken;
  if (!expected || expected.length < 16) return false;
  return header === expected;
}

async function deviceOf(ctx: AppContext, header: string | undefined) {
  if (!header?.startsWith("Bearer ")) return null;
  return await findDeviceByToken(ctx.db.db, header.slice(7));
}

export function routeRemoteWriteControl(app: AppHono, ctx: AppContext): void {
  app.post("/internal/remote-write/kill-switch", async (c) => {
    if (!operatorAllowed(ctx, c.req.header("x-operator-token"))) {
      return c.json({ error: "not_found" }, 404);
    }
    await sweepExpired(ctx);
    const body = (await c.req.json().catch(() => ({}))) as { reason?: unknown };
    const reason = typeof body.reason === "string" ? body.reason.slice(0, 200) : "operator:manual";
    const control = await activateKillSwitch(ctx, reason);
    // 激活只保证「不再签发」。响应必须如实停在 drains 中（DRAINING），
    // 是否已排空由下一次 status/sweep 用真实计数判定——不能在这一步猜。
    return c.json({ ...control, activated: control.changed });
  });

  app.get("/internal/remote-write/status", async (c) => {
    if (!operatorAllowed(ctx, c.req.header("x-operator-token"))) {
      return c.json({ error: "not_found" }, 404);
    }
    await sweepExpired(ctx);
    return c.json(await settleControl(ctx));
  });

  app.post("/internal/remote-write/enable", async (c) => {
    if (!operatorAllowed(ctx, c.req.header("x-operator-token"))) {
      return c.json({ error: "not_found" }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as { reason?: unknown };
    const reason = typeof body.reason === "string" ? body.reason.slice(0, 200) : "operator:enable";
    const result = await enableRemoteWrite(ctx, reason);
    if (!result.ok) return c.json({ error: "NOT_DISABLED", status: result.status }, 409);
    return c.json(result.control);
  });

  // 设备面只读：Desktop 用它展示当前远程写状态（不含任何令牌/参数）。
  app.get("/device/remote-write/status", async (c) => {
    const device = await deviceOf(ctx, c.req.header("authorization"));
    if (!device || device.status !== "active") return c.json({ error: "invalid_token" }, 401);
    await sweepExpired(ctx);
    const control = await settleControl(ctx);
    return c.json({
      status: control.status,
      generation: control.generation,
      outstanding: control.outstanding,
      activated_at_ms: control.activatedAtMs,
      drained_at_ms: control.drainedAtMs,
      now: control.now,
      // P2-B2B-5.5A：语义字段。旧 Desktop 只读上面那几个键（解析器容错），
      // 因此这里是**纯增量**：不改变既有字段的含义，也不要求老客户端理解。
      //
      // 三个字段的存在理由不同：
      // - `revocation_semantics` 是**契约标识**，不是状态。将来如果改成
      //   设备确认型撤销（方案 B），这里会变成另一个值；客户端遇到不认识
      //   的值必须按「无强保证」处理（fail-safe），不能默认安全。
      // - `lease_accounting_drained` 把「租约统计已排空」这件事从
      //   `status === 'disabled'` 里显式拎出来——两者今天等价，但语义不同：
      //   前者是计数事实，后者是控制面状态。客户端不该靠字符串比较去推断。
      // - `previously_authorized_commit_may_complete` 恒为 true：这是当前
      //   架构的能力边界（5.4 已实测），不是某一刻的瞬时量。缺字段时客户端
      //   必须按 true 处理。
      revocation_semantics: 'lease_accounting_only',
      lease_accounting_drained: control.status === 'disabled',
      previously_authorized_commit_may_complete: true
    });
  });
}
