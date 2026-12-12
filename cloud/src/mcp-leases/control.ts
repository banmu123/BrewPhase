import { and, eq, sql } from "drizzle-orm";
import type { AppContext } from "../context.js";
import { mcpExecutionLeases, mcpRemoteWriteControl } from "../db/schema.js";
import { DRAIN_GRACE_MS, sweepExpired } from "./service.js";

/**
 * P2-B2B-5.3C：Kill Switch 的持久化状态机。
 *
 * ```text
 * enabled ──activate──▶ draining ──(无在途 Lease)──▶ disabled
 *    ▲                                                  │
 *    └──────────────── enable（generation+1）────────────┘
 * ```
 *
 * 三条硬约束：
 * 1. 状态只存在 PostgreSQL。重启后 `draining` 不会退回 `enabled`。
 * 2. 激活与 Lease 签发共用 `mcp_remote_write_control` 这一行的 `FOR UPDATE`
 *    （签发事务里第一把锁就是它，之后才是 grant 行）——见 `issueLease`。
 * 3. `disabled` 只能由 `draining` 且「在途 Lease 计数为 0」推出；计数判定与
 *    `drainGrant` 用同一个安全窗口（`expires_at_ms + DRAIN_GRACE_MS <= now` 才算死）。
 */

export const CONTROL_SCOPE = "global";

export type ControlStatus = "enabled" | "draining" | "disabled";

export type ControlSnapshot = {
  status: ControlStatus;
  generation: number;
  activatedAtMs: number | null;
  drainedAtMs: number | null;
  reason: string | null;
  outstanding: number;
  now: number;
};

type Tx = Parameters<Parameters<AppContext["db"]["db"]["transaction"]>[0]>[0];

/** 在途 Lease：仍 issued 且未过安全窗口。必须与 drainGrant 的判据一致。 */
export async function countOutstanding(tx: Tx, now: number): Promise<number> {
  const rows = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(mcpExecutionLeases)
    .where(
      and(
        eq(mcpExecutionLeases.status, "issued"),
        sql`${mcpExecutionLeases.expiresAtMs} + ${DRAIN_GRACE_MS} > ${now}`
      )
    );
  return rows[0]?.n ?? 0;
}

async function lockControl(tx: Tx) {
  const rows = await tx
    .select()
    .from(mcpRemoteWriteControl)
    .where(eq(mcpRemoteWriteControl.scope, CONTROL_SCOPE))
    .for("update")
    .limit(1);
  return rows[0] ?? null;
}

/** 只读状态（不计数、不开事务）：tools/list 与路由预检用它，避免每请求多一次聚合。 */
export async function readControlStatus(ctx: AppContext): Promise<ControlStatus> {
  const rows = await ctx.db.db
    .select({ status: mcpRemoteWriteControl.status })
    .from(mcpRemoteWriteControl)
    .where(eq(mcpRemoteWriteControl.scope, CONTROL_SCOPE))
    .limit(1);
  // 行缺失 = 未初始化 = 视为 disabled（fail-closed），而不是放行。
  return (rows[0]?.status ?? "disabled") as ControlStatus;
}

export async function readControl(ctx: AppContext): Promise<ControlSnapshot> {
  const now = Date.now();
  const rows = await ctx.db.db
    .select()
    .from(mcpRemoteWriteControl)
    .where(eq(mcpRemoteWriteControl.scope, CONTROL_SCOPE))
    .limit(1);
  const row = rows[0];
  const outstanding = await ctx.db.db.transaction(async (tx) => countOutstanding(tx, now));
  return {
    status: (row?.status ?? "disabled") as ControlStatus,
    generation: row?.generation ?? 0,
    activatedAtMs: row?.activatedAtMs ?? null,
    drainedAtMs: row?.drainedAtMs ?? null,
    reason: row?.reason ?? null,
    outstanding,
    now,
  };
}

/**
 * 激活：`enabled → draining`。
 *
 * 幂等：已在 `draining` / `disabled` 时**不**再递增 generation、不覆盖原因。
 * 这一步只改 control 行，不阻塞在途 Lease，也不改动任何 Lease 记录。
 */
export async function activateKillSwitch(
  ctx: AppContext,
  reason: string
): Promise<ControlSnapshot & { changed: boolean }> {
  const now = Date.now();
  return ctx.db.db.transaction(async (tx) => {
    const row = await lockControl(tx);
    if (!row) throw new Error("remote write control row is missing");
    const changed = row.status === "enabled";
    if (row.status === "enabled") {
      await tx
        .update(mcpRemoteWriteControl)
        .set({
          status: "draining",
          generation: sql`${mcpRemoteWriteControl.generation} + 1`,
          activatedAtMs: now,
          drainedAtMs: null,
          reason,
          updatedAt: new Date()
        })
        .where(eq(mcpRemoteWriteControl.scope, CONTROL_SCOPE));
    }
    const fresh = await lockControl(tx);
    const outstanding = await countOutstanding(tx, now);
    return {
      status: (fresh?.status ?? "draining") as ControlStatus,
      generation: fresh?.generation ?? 0,
      activatedAtMs: fresh?.activatedAtMs ?? null,
      drainedAtMs: fresh?.drainedAtMs ?? null,
      reason: fresh?.reason ?? null,
      outstanding,
      now,
      changed
    };
  });
}

/** 收敛：`draining` 且无在途 Lease → `disabled`。可安全重复调用。 */
export async function settleControl(ctx: AppContext): Promise<ControlSnapshot> {
  const now = Date.now();
  return ctx.db.db.transaction(async (tx) => {
    const row = await lockControl(tx);
    if (!row) throw new Error("remote write control row is missing");
    let status = row.status as ControlStatus;
    let drainedAtMs = row.drainedAtMs;
    if (status === "draining") {
      const outstanding = await countOutstanding(tx, now);
      if (outstanding === 0) {
        await tx
          .update(mcpRemoteWriteControl)
          .set({ status: "disabled", drainedAtMs: now, updatedAt: new Date() })
          .where(eq(mcpRemoteWriteControl.scope, CONTROL_SCOPE));
        status = "disabled";
        drainedAtMs = now;
      }
    }
    const outstanding = await countOutstanding(tx, now);
    return {
      status,
      generation: row.generation,
      activatedAtMs: row.activatedAtMs ?? null,
      drainedAtMs: drainedAtMs ?? null,
      reason: row.reason ?? null,
      outstanding,
      now
    };
  });
}

/**
 * 重新启用：只允许从 `disabled` 出发，且 generation+1。
 * 旧 Lease 不会复活——它们的 `expires_at + grace` 早已过去，任何签发/执行路径都会拒绝。
 */
export async function enableRemoteWrite(
  ctx: AppContext,
  reason: string
): Promise<{ ok: true; control: ControlSnapshot } | { ok: false; code: "NOT_DISABLED"; status: ControlStatus }> {
  const now = Date.now();
  return ctx.db.db.transaction(async (tx) => {
    const row = await lockControl(tx);
    if (!row) throw new Error("remote write control row is missing");
    const status = row.status as ControlStatus;
    if (status !== "disabled") return { ok: false as const, code: "NOT_DISABLED" as const, status };
    await tx
      .update(mcpRemoteWriteControl)
      .set({
        status: "enabled",
        generation: sql`${mcpRemoteWriteControl.generation} + 1`,
        activatedAtMs: null,
        drainedAtMs: null,
        reason,
        updatedAt: new Date()
      })
      .where(eq(mcpRemoteWriteControl.scope, CONTROL_SCOPE));
    return {
      ok: true as const,
      control: {
        status: "enabled" as const,
        generation: row.generation + 1,
        activatedAtMs: null,
        drainedAtMs: null,
        reason,
        outstanding: await countOutstanding(tx, now),
        now
      }
    };
  });
}

/**
 * 启动时把 env 的 Kill Switch 映射到持久状态：
 * - env=1 且库里还是 enabled → 升级为 draining（并记录原因）；
 * - 库里已是 draining/disabled → **保持不动**（绝不因为 env 没设就复活）；
 * - env 未设且库里 disabled → 保持 disabled（重新启用必须走显式 API）。
 *
 * 先跑一次 sweepExpired，让「启动前就已经过了安全窗口」的 Lease 先物化，
 * 这样没有在途时可以直接收敛到 disabled。
 */
export async function initializeControl(ctx: AppContext): Promise<ControlSnapshot> {
  await sweepExpired(ctx);
  if (ctx.env.remoteWriteKillSwitch === "1") {
    return await settleControl(ctx).then(async (snapshot) =>
      snapshot.status === "enabled"
        ? await activateKillSwitch(ctx, "env:BREWPHASE_REMOTE_WRITE_KILL_SWITCH")
        : snapshot
    );
  }
  return await settleControl(ctx);
}
