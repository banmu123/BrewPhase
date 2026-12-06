import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REMOTE_GRANT_ACK_TIMEOUT_MS } from "../../src/link/schemas.js";
import { resetRateLimiter } from "../../src/security/rate-limit.js";
import { createLinkHarness, type LinkHarness } from "../helpers/link-server.js";
import {
  grantAck,
  goOnline,
  okRes,
  seedDevice,
  seedGrant,
  seedUser,
  waitUntil,
  type DeviceKeys,
  type OnlineDevice,
} from "../helpers/forward.js";
import { revokeGrantFromOnlineDevice, revokeGrantsFromOnlineDevices } from "../../src/mcp-oauth/grant-sync.js";
import { revokeMcpGrantAndSessions } from "../../src/mcp-oauth/sessions.js";
import type { AppContext } from "../../src/context.js";

/**
 * Grant 撤销 → 在线 Desktop 通知（Phase 3.1-C）与离线/重连闭环。
 *
 * ## 这一组用**真** WSS，不是 mock
 *
 * 被测的是「数据库撤销提交之后，怎么把 revoke 帧发给在线设备、ack 三态
 * （applied / rejected / 超时）怎么映射、失败时数据库撤销为什么仍然成立」。
 * mock 掉 `revokeGrant` 只能证明「代码有调用」，证明不了 fail-closed。
 *
 * ## 测试侧的固定顺序（源代码顺序不可动）
 *
 * `notifyPromise = revokeGrantFromOnlineDevice(...)` **先启动**，测试读到
 * revoke 帧后再回 ack，最后 `await notifyPromise`。反过来（先 await 通知再
 * 回 ack）会死锁：harness 的 sweep 是关闭的，ack 超时永远不会自触发。
 *
 * ## 派发拒绝码的三种形态（都是 fail-closed，语义不同）
 *
 * | 场景 | 派发返回 |
 * |---|---|
 * | 连接健康（无 syncLag）+ DB 已撤销 | `GRANT_REVOKED`（admitDispatch 数据库重读） |
 * | 连接处于 syncLag（rejected / ack_timeout 之后） | `GRANT_CONTEXT_INVALID`（第 2 步整台停路由先于 DB 重读） |
 * | 设备不在线 | `DEVICE_OFFLINE`（没有连接可路由） |
 *
 * 贯穿所有用例的不变量：**数据库撤销的真实生效从不依赖通知结果**。
 */

let h: LinkHarness;
let userId: string;
let deviceId: string;
let deviceKeys: DeviceKeys;
let deviceToken: string;
let online: OnlineDevice | null = null;

beforeEach(async () => {
  resetRateLimiter();
  h = await createLinkHarness();
  userId = await seedUser(h, "revoke-sync");
  const device = await seedDevice(h, userId);
  deviceId = device.deviceId;
  deviceKeys = device.keys;
  deviceToken = device.deviceToken;
  online = null;
});

afterEach(async () => {
  if (online) online.close();
  online = null;
  await h.close();
});

/** 直接撤销数据库（不经 forwarder 通知）：模拟「撤销事务已提交」。 */
async function revokeInDb(grantId: string): Promise<void> {
  const outcome = await revokeMcpGrantAndSessions(
    { db: h.ctx.db.db, pepper: "sync-test-pepper" },
    { grantId, userId, reason: "user_revoke" },
  );
  expect(outcome.ok).toBe(true);
}

async function dispatchCode(grantId: string, forUser: string = userId): Promise<string> {
  const result = await h.link.dispatchToolCall({ userId: forUser, grantId, tool: "search_records", arguments: {} });
  if (result.ok) return "OK";
  return result.error.code;
}

/** hello_ok 快照里的 grant_id 列表（重连后按数据库重建的那份）。 */
function helloGrantIds(device: OnlineDevice): Array<{ grant_id: string }> {
  const hello = device.frames.find((f) => f.type === "hello_ok") as { grants?: Array<{ grant_id: string }> } | undefined;
  return hello?.grants ?? [];
}

describe("在线设备：revoke 帧与 ack 三态", () => {
  it("在线 + ack applied → 通知结果 revoked，设备收到 op:\"revoke\" 帧", async () => {
    const grantId = await seedGrant(h, userId, { clientId: "chatgpt" });
    // **先握手**（grant 在 hello_ok 快照里被装上），再撤销数据库——
    // 这才是「DB 已提交、设备还留着旧 ctx」的真实撤销形态。
    online = await goOnline(h, { deviceId, deviceToken, keys: deviceKeys });
    await revokeInDb(grantId);

    const notifying = revokeGrantFromOnlineDevice(h.ctx, { userId, grantId, reason: "user_revoke" });
    const frame = await online.next((f) => f.type === "grant_update");
    expect(frame.op).toBe("revoke");
    expect(frame.grant_ctx).toBeTypeOf("string");
    online.send(grantAck(frame.grant_epoch as number, true));

    expect(await notifying).toMatchObject({ status: "revoked", deviceId });
    // ack 之后连接健康：没有 syncLag。
    expect(h.link.inspectForwarder().connections[0]?.syncLag).toBe(false);
    // DB 已撤销：派发被数据库重读拒绝。
    expect(await dispatchCode(grantId)).toBe("GRANT_REVOKED");
  });

  it("Desktop 主动拒绝（applied=false）→ failed/rejected，连接进入 syncLag；DB 撤销仍成立", async () => {
    const grantId = await seedGrant(h, userId, { clientId: "chatgpt" });
    online = await goOnline(h, { deviceId, deviceToken, keys: deviceKeys });
    await revokeInDb(grantId);

    const notifying = revokeGrantFromOnlineDevice(h.ctx, { userId, grantId, reason: "user_revoke" });
    const frame = await online.next((f) => f.type === "grant_update");
    online.send(grantAck(frame.grant_epoch as number, false, "protocol_violation"));

    expect(await notifying).toMatchObject({ status: "failed", reason: "rejected", deviceId });
    expect(h.link.inspectForwarder().connections[0]?.syncLag).toBe(true);

    // 通知失败 ≠ 撤销失效。syncLag 下整台设备先于 DB 重读停路由——
    // 拒绝码是 GRANT_CONTEXT_INVALID，DB 里的撤销由重连后的快照收敛。
    expect(await dispatchCode(grantId)).toBe("GRANT_CONTEXT_INVALID");
    // 重连即恢复一致：快照不再含被撤销 grant，DB 重读给出权威拒绝。
    online.close();
    await waitUntil(() => h.link.inspectForwarder().connections.length === 0, "old connection gone");
    online = await goOnline(h, { deviceId, deviceToken, keys: deviceKeys });
    expect(helloGrantIds(online)).toHaveLength(0);
    expect(await dispatchCode(grantId)).toBe("GRANT_REVOKED");
  });

  it("ack 超时（sweep 判定）→ failed/ack_timeout + syncLag；DB 撤销仍成立", async () => {
    const grantId = await seedGrant(h, userId, { clientId: "chatgpt" });
    online = await goOnline(h, { deviceId, deviceToken, keys: deviceKeys });
    await revokeInDb(grantId);

    const notifying = revokeGrantFromOnlineDevice(h.ctx, { userId, grantId, reason: "user_revoke" });
    await online.next((f) => f.type === "grant_update");
    // 不回 ack：把转发层时钟推过 ack 超时（不等真实 3 秒）。
    h.link.sweep(performance.now() + REMOTE_GRANT_ACK_TIMEOUT_MS + 1);

    expect(await notifying).toMatchObject({ status: "failed", reason: "ack_timeout", deviceId });
    expect(h.link.inspectForwarder().connections[0]?.syncLag).toBe(true);
    expect(await dispatchCode(grantId)).toBe("GRANT_CONTEXT_INVALID");

    // 重连收敛：快照重建，DB 重读给出权威拒绝。
    online.close();
    await waitUntil(() => h.link.inspectForwarder().connections.length === 0, "old connection gone");
    online = await goOnline(h, { deviceId, deviceToken, keys: deviceKeys });
    expect(helloGrantIds(online)).toHaveLength(0);
    expect(await dispatchCode(grantId)).toBe("GRANT_REVOKED");
  });

  it("在途请求随撤销收敛（revokeInstalled 语义）：GRANT_REVOKED，迟到 res 被忽略", async () => {
    const grantId = await seedGrant(h, userId, { clientId: "chatgpt" });
    online = await goOnline(h, { deviceId, deviceToken, keys: deviceKeys });

    // 证明可以派发，并留一条在途请求（设备不回 res）。
    const inflight = h.link.dispatchToolCall({ userId, grantId, tool: "search_records", arguments: {} });
    const req = await online.next((f) => f.type === "req");

    await revokeInDb(grantId);
    const notifying = revokeGrantFromOnlineDevice(h.ctx, { userId, grantId, reason: "user_revoke" });
    const frame = await online.next((f) => f.type === "grant_update");
    online.send(grantAck(frame.grant_epoch as number, true));
    expect(await notifying).toMatchObject({ status: "revoked" });

    // 在途请求以 GRANT_REVOKED 结束——不等 Desktop 的 res。
    expect(await inflight).toMatchObject({ ok: false, error: { code: "GRANT_REVOKED" } });

    // 迟到的 res 不产生二次交付。
    online.send(okRes(String(req.id), { leak: true }));
    await waitUntil(() => h.link.inspectForwarder().counts.pending === 0, "pending drained");
    expect(h.link.inspectForwarder().counts).toMatchObject({ pending: 0 });
  });
});

describe("离线与重连", () => {
  it("设备离线 → skipped_offline（不伪造通知成功）；重连后 hello_ok 不含被撤销 Grant", async () => {
    const grantId = await seedGrant(h, userId, { clientId: "chatgpt" });
    await revokeInDb(grantId);
    // 设备从未上线：inspect 里没有这个用户的连接。
    const result = await revokeGrantFromOnlineDevice(h.ctx, { userId, grantId, reason: "user_revoke" });
    expect(result).toMatchObject({ status: "skipped_offline" });

    // 重连：快照按数据库重建——被撤销的 Grant 不应出现。
    online = await goOnline(h, { deviceId, deviceToken, keys: deviceKeys });
    expect(helloGrantIds(online)).toHaveLength(0);

    // 旧授权上下文不能恢复：派发被数据库重读拒绝。
    expect(await dispatchCode(grantId)).toBe("GRANT_REVOKED");
  });

  it("在线设备保留旧 ctx 时直改数据库撤销 → 派发仍被 GRANT_REVOKED 拒绝（admitDispatch 是最终边界）", async () => {
    const grantId = await seedGrant(h, userId, { clientId: "chatgpt" });
    online = await goOnline(h, { deviceId, deviceToken, keys: deviceKeys });

    // 先证明能派发（快照里有这条 grant）。
    const before = h.link.dispatchToolCall({ userId, grantId, tool: "search_records", arguments: {} });
    const req = await online.next((f) => f.type === "req");
    online.send(okRes(String(req.id), {}));
    expect((await before).ok).toBe(true);

    // 模拟「通知还没发、数据库已经撤销」的窗口：只改库，不走 forwarder。
    await revokeInDb(grantId);
    // 设备上的旧 ctx 还在（byGrantId 未清理），但派发必须在数据库重读处被拒。
    expect(await dispatchCode(grantId)).toBe("GRANT_REVOKED");
  });

  it("连接断开期间通知 → skipped_offline（连接已从路由表移除）", async () => {
    const grantId = await seedGrant(h, userId, { clientId: "chatgpt" });
    await revokeInDb(grantId);
    online = await goOnline(h, { deviceId, deviceToken, keys: deviceKeys });
    online.close();
    await waitUntil(
      () => h.link.inspectForwarder().connections.length === 0,
      "connection removed from routing table",
    );

    const result = await revokeGrantFromOnlineDevice(h.ctx, { userId, grantId, reason: "user_revoke" });
    expect(result).toMatchObject({ status: "skipped_offline" });
    // 没有连接可路由：DEVICE_OFFLINE（可重试的诚实回答，不伪造在线）。
    expect(await dispatchCode(grantId)).toBe("DEVICE_OFFLINE");
  });

  it("没有 link（纯 HTTP 进程）→ skipped_no_link，DB 撤销不受影响", async () => {
    const grantId = await seedGrant(h, userId, { clientId: "chatgpt" });
    await revokeInDb(grantId);
    const ctxWithoutLink = { ...h.ctx, link: undefined } as AppContext;
    const result = await revokeGrantFromOnlineDevice(ctxWithoutLink, {
      userId,
      grantId,
      reason: "user_revoke",
    });
    expect(result).toMatchObject({ status: "skipped_no_link" });
    // 无 link 进程里也没有连接可路由：DEVICE_OFFLINE。撤销在 DB 里成立，
    // 由下一次带 link 的进程/重连收敛（有专门的快照用例覆盖）。
    expect(await dispatchCode(grantId)).toBe("DEVICE_OFFLINE");
    expect(helloGrantIds(online ?? (await goOnline(h, { deviceId, deviceToken, keys: deviceKeys })))).toHaveLength(0);
  });

  it("通知失败（rejected）后设备重连：快照重建，撤销上下文恢复一致", async () => {
    const grantId = await seedGrant(h, userId, { clientId: "chatgpt" });
    online = await goOnline(h, { deviceId, deviceToken, keys: deviceKeys });
    await revokeInDb(grantId);

    const notifying = revokeGrantFromOnlineDevice(h.ctx, { userId, grantId, reason: "user_revoke" });
    const frame = await online.next((f) => f.type === "grant_update");
    online.send(grantAck(frame.grant_epoch as number, false));
    expect(await notifying).toMatchObject({ status: "failed", reason: "rejected" });

    online.close();
    await waitUntil(() => h.link.inspectForwarder().connections.length === 0, "old connection gone");
    online = await goOnline(h, { deviceId, deviceToken, keys: deviceKeys });
    expect(h.link.inspectForwarder().connections[0]?.syncLag).toBe(false);
    expect(helloGrantIds(online)).toHaveLength(0);
  });
});

describe("批量撤销同步（CIMD 跨用户场景的最小可复现）", () => {
  it("在线用户 revoked、离线用户 skipped_offline：单条失败不阻断其余", async () => {
    const onlineGrant = await seedGrant(h, userId, { clientId: "chatgpt" });
    online = await goOnline(h, { deviceId, deviceToken, keys: deviceKeys });
    await revokeInDb(onlineGrant);

    // 第二个用户 + 一条设备，但**不**让它上线（离线路径）。
    const otherUser = await seedUser(h, "revoke-sync-offline");
    await seedDevice(h, otherUser);
    const offlineGrant = await seedGrant(h, otherUser, { clientId: "chatgpt" });
    await revokeMcpGrantAndSessions(
      { db: h.ctx.db.db, pepper: "sync-test-pepper" },
      { grantId: offlineGrant, userId: otherUser, reason: "user_revoke" },
    );

    const batching = revokeGrantsFromOnlineDevices(
      h.ctx,
      [
        { grantId: onlineGrant, userId },
        { grantId: offlineGrant, userId: otherUser },
        { grantId: "00000000-0000-4000-8000-000000000abc", userId: otherUser },
      ],
      "client_id_mismatch",
    );
    const frame = await online.next((f) => f.type === "grant_update");
    expect(frame.op).toBe("revoke");
    online.send(grantAck(frame.grant_epoch as number, true));

    const entries = await batching;
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({ grantId: onlineGrant, result: { status: "revoked", deviceId } });
    expect(entries[1]).toMatchObject({ grantId: offlineGrant, result: { status: "skipped_offline" } });
    expect(entries[2]).toMatchObject({ grantId: "00000000-0000-4000-8000-000000000abc", result: { status: "skipped_offline" } });
  });

  it("一台设备拒绝不影响另一台设备收到撤销（错误隔离）", async () => {
    // 用户 A：设备在线且会拒绝；用户 B：设备在线且会 ack。
    const grantA = await seedGrant(h, userId, { clientId: "chatgpt" });
    online = await goOnline(h, { deviceId, deviceToken, keys: deviceKeys });
    await revokeInDb(grantA);

    const userB = await seedUser(h, "revoke-sync-b");
    const deviceB = await seedDevice(h, userB);
    const grantB = await seedGrant(h, userB, { clientId: "claude" });
    // **先让 B 握手**（grantB 进快照被装上），再撤销数据库——与 A 同一形态。
    const onlineB = await goOnline(h, { deviceId: deviceB.deviceId, deviceToken: deviceB.deviceToken, keys: deviceB.keys });
    await revokeMcpGrantAndSessions(
      { db: h.ctx.db.db, pepper: "sync-test-pepper" },
      { grantId: grantB, userId: userB, reason: "user_revoke" },
    );

    // 批量通知**先启动**（内部逐 grant 等 ack），再分别回 ack——
    // 顺序反了会死锁在「等 A 的 ack」上，退化成 ack_timeout。
    const batching = revokeGrantsFromOnlineDevices(
      h.ctx,
      [
        { grantId: grantA, userId },
        { grantId: grantB, userId: userB },
      ],
      "client_id_mismatch",
    );

    const frameA = await online.next((f) => f.type === "grant_update");
    online.send(grantAck(frameA.grant_epoch as number, false));
    const frameB = await onlineB.next((f) => f.type === "grant_update");
    onlineB.send(grantAck(frameB.grant_epoch as number, true));

    const entries = await batching;
    expect(entries[0]).toMatchObject({ grantId: grantA, result: { status: "failed", reason: "rejected" } });
    expect(entries[1]).toMatchObject({ grantId: grantB, result: { status: "revoked" } });
    onlineB.close();
  });

  it("没有 link → 全部条目 skipped_no_link，永不抛错", async () => {
    const ctxWithoutLink = { ...h.ctx, link: undefined } as AppContext;
    const entries = await revokeGrantsFromOnlineDevices(
      ctxWithoutLink,
      [{ grantId: "00000000-0000-4000-8000-000000000def", userId }],
      "client_id_mismatch",
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.result).toMatchObject({ status: "skipped_no_link" });
  });
});
