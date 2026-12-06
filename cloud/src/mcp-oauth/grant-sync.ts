import type { AppContext } from "../context.js";
import { orderMcpScopes } from "./constants.js";

/**
 * Grant → 在线 Desktop 的同步收口。
 *
 * ## 它在整条链路里的位置
 *
 * ```
 * ① mcp_grants / mcp_auth_codes / mcp_auth_requests  ── 一个事务，提交
 * ② 本模块：把 grant 增量发给在线设备，等 ack          ── 提交之后才做
 * ③ 302 回客户端带 code
 * ```
 *
 * **顺序不可交换，也不可回滚**：数据库里的授权与设备是否在线是两个独立的
 * 生命周期。设备离线时授权依然成立（下次握手时 `hello_ok` 会按数据库重建
 * 快照），因为同步失败去回滚数据库，会让「设备刚好断线」变成「用户点了
 * 同意却没授权」——那是最糟的一种失败。
 *
 * ## 为什么只看 `inspectForwarder()`
 *
 * 路由层不该看到 socket、`ConnectionRegistry` 或 `grant_ctx`。转发层已经
 * 维护了「每条连接装了哪些 grant」的全部事实，`inspect()` 是它的只读投影。
 * 这里据此回答三个问题：这个用户有没有在线连接 / 那条连接装没装这条 grant /
 * 装的那份 scope 与数据库是否一致。
 *
 * 选取规则是「**当前用户的任意一条连接**」：Phase 1.3 是单设备模型，
 * 多设备（`is_primary`、用户选择）属 1.4。这里不发明「选哪台」的策略。
 */

export type GrantSyncStatus =
  | "skipped_no_link"
  | "skipped_offline"
  | "skipped_installed"
  | "installed"
  | "replaced"
  | "failed";

export interface GrantSyncResult {
  status: GrantSyncStatus;
  /** 失败原因（来自转发层），只用于日志与审计，不进 HTTP 响应。 */
  reason?: string;
  deviceId?: string;
}

export interface GrantSyncInput {
  userId: string;
  grantId: string;
  clientId: string;
  clientName: string;
  scopes: readonly string[];
  /** **单条 grant** 的版本，不是设备级 `grant_epoch`。 */
  epoch: number;
}

function sameScopes(a: readonly string[], b: readonly string[]): boolean {
  const left = orderMcpScopes(a);
  const right = orderMcpScopes(b);
  return left.length === right.length && left.every((scope, index) => scope === right[index]);
}

/**
 * 把一条已提交的 grant 同步到在线设备。
 *
 * **永不抛错**：调用方已经拿到了一个有效的授权码，任何同步异常都不能让它
 * 变成 500（那样客户端永远拿不到 code）。失败只记录，路由由转发层自己的
 * fail-closed 规则处理——未 ack 的 ctx 本来就不可派发。
 */
export async function syncGrantToOnlineDevice(
  ctx: AppContext,
  input: GrantSyncInput,
): Promise<GrantSyncResult> {
  const link = ctx.link;
  if (!link) return { status: "skipped_no_link" };

  let connections;
  try {
    connections = link.inspectForwarder().connections;
  } catch {
    // 诊断接口本身出错也不该影响授权结果。
    return { status: "failed", reason: "inspect_failed" };
  }

  const connection = connections.find((entry) => entry.userId === input.userId);
  if (!connection) return { status: "skipped_offline" };

  const deviceId = connection.deviceId;
  const slot = connection.grants.find((entry) => entry.grantId === input.grantId);

  // 已安装且 scope 一致 → 不重复发帧。
  //
  // 重复 install 在转发层会被当成「同一条 grant 再装一次」并先卸旧 ctx，
  // 也就是一次无谓的 revoke + install 往返；更糟的是它会把设备级
  // `grant_epoch` 白涨一格。scope 没变就什么都不做，是唯一正确的选择。
  if (slot?.installed === true && sameScopes(slot.scopes, input.scopes)) {
    return { status: "skipped_installed", deviceId };
  }

  const grant = {
    grantId: input.grantId,
    clientId: input.clientId,
    clientName: input.clientName,
    scopes: [...input.scopes],
    epoch: input.epoch,
  };

  try {
    const outcome = slot
      ? await link.replaceGrant({ deviceId, grant, reason: "scope_changed" })
      : await link.installGrant({ deviceId, grant });
    if (outcome.ok) {
      return { status: slot ? "replaced" : "installed", deviceId };
    }
    // `sync_lag` / `ack_timeout` / `rejected` / `offline` 都**不能**被当成
    // 「已经装好」。转发层已经把该连接或该 grant 置为不可路由，这里只负责
    // 如实记账。
    return { status: "failed", reason: outcome.reason, deviceId };
  } catch {
    // **不记录异常消息**：它的来源是转发层的序列化/网络栈，无法保证不含
    // 帧内容（帧里有 grant_ctx 与 scope）。失败原因用固定枚举即可定位。
    return { status: "failed", reason: "exception", deviceId };
  }
}

// ---------------------------------------------------------------------------
// Grant 撤销同步（Phase 3.1-C）
//
// 与 `syncGrantToOnlineDevice` 共享同一条生命周期纪律：**数据库先行，
// 通知在后**。撤销的真实生效从不依赖通知成功——Cloud 的 `admitDispatch`
// 每次派发都会重读数据库授权状态，那是最终安全边界；这里的职责只是让
// 在线设备**尽快**知道，好让它停掉路由、结算在途请求。
// ---------------------------------------------------------------------------

export type GrantRevokeSyncStatus =
  | "skipped_no_link"
  | "skipped_offline"
  /** 设备在线但这条 grant 从没装到它身上（无 ctx 可撤）——不是失败。 */
  | "not_installed"
  | "revoked"
  | "failed";

export interface GrantRevokeSyncResult {
  status: GrantRevokeSyncStatus;
  /** 失败/未安装原因（来自转发层枚举），只用于日志与审计，不进 HTTP 响应。 */
  reason?: string;
  deviceId?: string;
}

export interface GrantRevokeSyncInput {
  userId: string;
  grantId: string;
  /** 进 `grant_update op:"revoke"` 的 reason（Desktop 侧日志用）。 */
  reason: string;
}

/**
 * 把一条**已提交**的 Grant 撤销通知给当前用户的在线设备。
 *
 * **永不抛错**：调用点的数据库撤销已经提交，任何同步异常都不能把它变成
 * 一次失败的 HTTP 响应（那会诱导客户端重试，而重试只会得到
 * `already_revoked`——两次结果自相矛盾）。失败只返回状态，由调用方记账。
 */
export async function revokeGrantFromOnlineDevice(
  ctx: AppContext,
  input: GrantRevokeSyncInput,
): Promise<GrantRevokeSyncResult> {
  const link = ctx.link;
  if (!link) return { status: "skipped_no_link" };

  let connections;
  try {
    connections = link.inspectForwarder().connections;
  } catch {
    return { status: "failed", reason: "inspect_failed" };
  }

  // 单设备模型（Phase 1.3）：取当前用户的任意一条连接，不发明「选哪台」。
  const connection = connections.find((entry) => entry.userId === input.userId);
  if (!connection) return { status: "skipped_offline" };

  try {
    const outcome = await link.revokeGrant({
      deviceId: connection.deviceId,
      grantId: input.grantId,
      reason: input.reason,
    });
    if (outcome.ok) {
      return { status: "revoked", deviceId: connection.deviceId };
    }
    // offline / sync_lag / ack_timeout / rejected / not_installed：
    // 全部如实返回，绝不把失败伪装成成功。sync_lag / ack_timeout / rejected
    // 时转发层已把该 grant 置为不可路由（fail-closed），这里只是记账。
    if (outcome.reason === "not_installed") {
      return { status: "not_installed", deviceId: connection.deviceId };
    }
    return { status: "failed", reason: outcome.reason, deviceId: connection.deviceId };
  } catch {
    return { status: "failed", reason: "exception", deviceId: connection.deviceId };
  }
}

export interface RevokedGrantRef {
  grantId: string;
  userId: string;
}

export interface GrantRevokeBatchEntry {
  grantId: string;
  userId: string;
  result: GrantRevokeSyncResult;
}

/**
 * 批量撤销通知的**设备级**最大并发数（Phase 3.1.1）。
 *
 * 依据：`REMOTE_GRANT_ACK_TIMEOUT_MS = 3s` 是单条通知的最坏占用时长；
 * 帧很小、`bumpGrantEpoch` 是不同行的 UPDATE，8 路并发不会给 WSS 或
 * 数据库造成可观压力，却能把「N 台设备 × 3s」的串行最坏值压到
 * `ceil(N/8) × 3s`。固定 worker 数——不是无限制 `Promise.all`。
 */
export const MAX_CONCURRENT_REVOKE_NOTIFY = 8;

/**
 * 批量撤销同步：CIMD `client_id_mismatch` 这类**跨用户**批量撤销的提交后
 * 通知（Phase 3.1-D；调度优化见 Phase 3.1.1）。
 *
 * ## 调度模型：按设备分组 —— 组内串行，组间有界并发
 *
 * **同设备必须串行**，这是协议现实而非风格选择（`forwarder.ts` 实读结论）：
 * - 每条连接只有**一个** `pendingAck` 槽（`sendGrantUpdateAndAwait`）。同一
 *   连接上两条 `grant_update` 同时在途时，后一条会把前一条 resolve 成
 *   `"offline"`（supersede）——并发即互相顶掉，两条都拿不到真实 ack。
 * - `handleGrantAck` 按 `grant_epoch` 精确匹配；epoch 由
 *   `bumpGrantEpoch` 递增，但**帧顺序**要靠 `serialize(deviceId)` 临界段
 *   保证。Desktop 对 `<= 当前` 的帧一律丢弃，乱序 = 静默丢帧。
 * - 因此本函数对同一 deviceId 的多条撤销**显式按输入顺序逐条 await**，
 *   不依赖调用时机去碰 forwarder 的串行链。
 *
 * **不同设备可以并发**：连接、`pendingAck`、`serialize` 链都按 deviceId
 * 独立；`syncLag` 是连接级状态且只在重新握手时重建，并发通知之间互不
 * 可见——一台设备的 ack 超时（3s）只会占住一个 worker，不会拖住其他
 * 设备的撤销通知。
 *
 * ## 结果与错误隔离
 *
 * - 返回数组**严格按输入顺序**（按 index 回填，与调度完成顺序无关）。
 * - 每条 grant 独立 try/catch，失败折叠成该条目自己的 `failed` 结果，
 *   绝不把异常伪装成成功，也绝不让单台设备的失败阻断其余条目。
 * - 离线设备在分组阶段就地回填 `skipped_offline`，不进队列。
 *
 * **数据库撤销先于本函数，本函数的任何结果都不影响它**——`admitDispatch`
 * 每次派发重读数据库，那才是最终安全边界。
 */
export async function revokeGrantsFromOnlineDevices(
  ctx: AppContext,
  grants: readonly RevokedGrantRef[],
  reason: string,
): Promise<GrantRevokeBatchEntry[]> {
  const link = ctx.link;
  if (!link) {
    return grants.map((grant) => ({ ...grant, result: { status: "skipped_no_link" as const } }));
  }

  let connections;
  try {
    connections = link.inspectForwarder().connections;
  } catch {
    return grants.map((grant) => ({
      ...grant,
      result: { status: "failed" as const, reason: "inspect_failed" },
    }));
  }

  // userId → 该用户当前在线连接的 deviceId（单设备模型：每用户最多一条）。
  const deviceByUser = new Map<string, string>();
  for (const connection of connections) {
    if (!deviceByUser.has(connection.userId)) {
      deviceByUser.set(connection.userId, connection.deviceId);
    }
  }

  // 按 deviceId 分组（协议的串行单元是设备，不是用户），保留组内输入顺序。
  const results: GrantRevokeBatchEntry[] = new Array(grants.length);
  const groups = new Map<string, Array<{ index: number; grant: RevokedGrantRef }>>();
  grants.forEach((grant, index) => {
    const deviceId = deviceByUser.get(grant.userId);
    if (!deviceId) {
      results[index] = { ...grant, result: { status: "skipped_offline" } };
      return;
    }
    const bucket = groups.get(deviceId);
    if (bucket) bucket.push({ index, grant });
    else groups.set(deviceId, [{ index, grant }]);
  });

  // 组间有界并发：固定 worker 数的取号循环（cursor 递增是同步段，无竞态）。
  // worker 只消费队列，不共享可变业务状态；组内异常已被 per-grant catch
  // 吸收，worker 本身不会 reject。
  const queue = [...groups.entries()];
  let cursor = 0;
  const runWorker = async (): Promise<void> => {
    for (;;) {
      const current = cursor;
      cursor += 1;
      const entry = queue[current];
      if (!entry) return;
      const [deviceId, bucket] = entry;
      for (const { index, grant } of bucket) {
        try {
          const outcome = await link.revokeGrant({ deviceId, grantId: grant.grantId, reason });
          if (outcome.ok) {
            results[index] = { ...grant, result: { status: "revoked", deviceId } };
          } else if (outcome.reason === "not_installed") {
            results[index] = { ...grant, result: { status: "not_installed", deviceId } };
          } else {
            results[index] = { ...grant, result: { status: "failed", reason: outcome.reason, deviceId } };
          }
        } catch {
          results[index] = { ...grant, result: { status: "failed", reason: "exception", deviceId } };
        }
      }
    }
  };
  const workerCount = Math.min(MAX_CONCURRENT_REVOKE_NOTIFY, queue.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}
